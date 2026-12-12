import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { pipeline as streamPipeline } from 'node:stream/promises';
import { Subject } from 'rxjs';
import { SettingsService } from '../../settings/settings.service.js';
import type { LocalWhisperModelId } from '../../settings/settings.types.js';
import {
  SpeechToTextProviderError,
  throwIfTranscriptionAborted,
} from '../speech-to-text.types.js';
import type {
  LocalWhisperModelState,
  LocalWhisperStatus,
  LocalWhisperTranscribeInput,
} from './local-whisper.types.js';
import {
  LOCAL_WHISPER_CATALOG,
  WHISPER_ONNX_FILES,
  WHISPER_SUPPORT_FILES,
  findWhisperModel,
  type LocalWhisperModelSpec,
} from './whisper-catalog.js';
import { describeUnsupportedPlatform } from './whisper-platform.js';
import { getElevenexDataRoot } from '../../config/app-data-paths.js';
import { runtimeComponents } from '../../config/runtime-components.js';
import { getBackendRuntimeRoot } from '../../config/runtime-paths.js';

/**
 * Weights live under the user's home rather than inside the app bundle so they
 * survive an update and can be deleted without reinstalling. The override
 * exists for machines whose home directory is on a small or network volume —
 * these models run to a gigabyte.
 *
 * Resolved per instance rather than at module load so the environment can be
 * set up before the service is constructed.
 */
function resolveCacheDir(): string {
  return (
    process.env.ELEVENEX_WHISPER_CACHE_DIR?.trim() ||
    join(getElevenexDataRoot(), 'whisper-models')
  );
}

/**
 * Written into a model's directory once its weights are on disk *and* a
 * pipeline has actually loaded from them. Presence of the .onnx files alone is
 * not enough — an interrupted download can leave a complete encoder and no
 * decoder, which would only fail at the moment the user tries to dictate.
 */
const COMPLETE_MARKER = '.elevenex-complete';

/**
 * Where weights are fetched from. `HF_ENDPOINT` is the variable the Hugging
 * Face tooling already uses, so a machine behind a mirror — common on the
 * locked-down hosts people attach as remote backends — needs no new setting.
 */
function resolveHfEndpoint(): string {
  const configured = process.env.HF_ENDPOINT?.trim();
  return (configured || 'https://huggingface.co').replace(/\/+$/, '');
}

/** Progress updates are coalesced to this cadence before hitting the SSE stream. */
const PROGRESS_EMIT_INTERVAL_MS = 300;

/**
 * How long a loaded pipeline is kept resident. Whisper Small holds ~250 MB, so
 * a long-idle session should give it back; a dictating user re-uses it and
 * never pays the load cost twice.
 */
const PIPELINE_IDLE_EVICT_MS = 10 * 60 * 1000;

interface DownloadJob {
  promise: Promise<void>;
  controller: AbortController;
  /** Per-file byte counts, so restarting a file cannot double-count progress. */
  loadedByFile: Map<string, number>;
  currentFile: string | null;
  cancelled: boolean;
}

/**
 * How much audio the language-detection pass looks at. Whisper decides the
 * language from a single 30 s window regardless, so feeding it more would cost
 * an extra encoder run for a token it has already committed to.
 */
const LANGUAGE_DETECTION_SAMPLES = 30 * 16_000;

/** Matches the `<|fr|>` style language tokens in the tokenizer's table. */
const LANGUAGE_TOKEN = /^<\|([a-z]{2,3})\|>$/;

/** The narrow slice of Transformers.js this service uses. */
interface WhisperPipeline {
  (
    audio: Float32Array,
    options: Record<string, unknown>,
  ): Promise<{ text?: unknown }>;
  dispose?: () => Promise<void> | void;
  /**
   * Reached into for language detection: the pipeline only exposes "transcribe
   * with this language", never "which language is this?".
   */
  model?: {
    generation_config?: {
      decoder_start_token_id?: number;
      lang_to_id?: Record<string, number>;
      suppress_tokens?: number[] | null;
    };
    generate?: (options: Record<string, unknown>) => Promise<unknown>;
  };
  processor?: (samples: Float32Array) => Promise<{ input_features?: unknown }>;
}

/**
 * Reads the last id out of whatever `generate` returned. The shape depends on
 * the options passed (bare tensor vs. dict), and int64 tensors come back as
 * BigInt, so this stays defensive rather than asserting one layout.
 */
function lastGeneratedTokenId(output: unknown): number | null {
  const tensor = output as { tolist?: () => unknown };
  if (typeof tensor?.tolist !== 'function') {
    return null;
  }
  const rows: unknown = tensor.tolist();
  const row: unknown = Array.isArray(rows) ? rows[0] : null;
  const last: unknown = Array.isArray(row) ? row[row.length - 1] : null;
  if (typeof last === 'bigint') {
    return Number(last);
  }
  return typeof last === 'number' ? last : null;
}

@Injectable()
export class LocalWhisperService implements OnModuleDestroy {
  private readonly logger = new Logger(LocalWhisperService.name);

  private readonly downloads = new Map<LocalWhisperModelId, DownloadJob>();
  private readonly errors = new Map<LocalWhisperModelId, string>();
  /** Cached readiness, so status polls do not stat the disk on every request. */
  private readonly readyCache = new Map<LocalWhisperModelId, boolean>();
  private readinessGeneration = 0;
  /** Reserves disk ownership as soon as removal is requested, before queuing. */
  private readonly removals = new Map<LocalWhisperModelId, Promise<void>>();
  private stopping = false;
  private shutdownPromise: Promise<void> | null = null;

  private loadedModel: LocalWhisperModelId | null = null;
  private pipelinePromise: Promise<WhisperPipeline> | null = null;
  private pipelineLoaded = false;
  /** A failed dispose can leave partially released sessions; never reuse them. */
  private pipelineNeedsDisposal = false;
  private evictTimer: NodeJS.Timeout | null = null;

  /**
   * Serializes everything that touches the resident pipeline — inference, the
   * post-download validation load/marker, complete removal, and shutdown.
   * Transfers keep disk ownership via `downloads` and cannot overlap removal.
   *
   * Two concurrent inferences would only thrash the CPU, but the dangerous
   * pair is a *load* racing an inference: loading a different model disposes
   * the current one, and a download finishing while the user dictates would
   * pull the weights out from under a running transcription.
   */
  private pipelineQueue: Promise<unknown> = Promise.resolve();

  /**
   * Set at construction on a machine ONNX Runtime has no build for, and
   * afterwards by a failed load. Non-null means every entry point below
   * refuses early with a message the user can act on.
   */
  private engineError: string | null = describeUnsupportedPlatform();
  private transformersPromise: Promise<TransformersModule> | null = null;

  private readonly changesSubject = new Subject<LocalWhisperStatus>();
  /** Status snapshots for the settings page's SSE stream. */
  readonly changes = this.changesSubject.asObservable();

  private lastEmitAt = 0;

  /** Where weights are stored. Fixed for the life of the service. */
  readonly cacheDir = resolveCacheDir();

  constructor(private readonly settingsService: SettingsService) {}

  onModuleDestroy(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.stopping = true;
    if (this.evictTimer) {
      clearTimeout(this.evictTimer);
      this.evictTimer = null;
    }
    for (const job of this.downloads.values()) {
      job.cancelled = true;
      job.controller.abort();
    }
    this.shutdownPromise = (async () => {
      // Native loads/inference cannot safely be interrupted with dispose().
      // Drain transfers and validation, then release native resources in order.
      await Promise.allSettled(
        [...this.downloads.values()].map((job) => job.promise),
      );
      try {
        await this.runExclusive(() => this.evictPipeline());
      } finally {
        this.changesSubject.complete();
      }
    })();
    return this.shutdownPromise;
  }

  async getStatus(): Promise<LocalWhisperStatus> {
    const settings = await this.settingsService.getSpeechToTextConfig();
    const models = await Promise.all(
      LOCAL_WHISPER_CATALOG.map((spec) => this.describe(spec)),
    );

    return {
      engineAvailable: !this.stopping && this.engineError === null,
      engineError: this.stopping
        ? 'The local speech engine is shutting down.'
        : this.engineError,
      cacheDir: this.cacheDir,
      selectedModel: settings.localModel,
      models,
    };
  }

  /** True when dictation could run right now without downloading anything. */
  async isReady(model: LocalWhisperModelId): Promise<boolean> {
    const cached = this.readyCache.get(model);
    if (cached !== undefined) {
      return cached;
    }

    const spec = findWhisperModel(model);
    if (!spec) {
      return false;
    }

    const generation = this.readinessGeneration;
    const ready = await this.hasCompleteDownload(spec);
    // A status scan started before deletion/download must not restore stale
    // readiness after that operation invalidated the cache.
    if (generation !== this.readinessGeneration) {
      return this.isReady(model);
    }
    this.readyCache.set(model, ready);
    return ready;
  }

  /**
   * Fetches the weights, then loads them once to prove they work.
   *
   * Detached from the request that starts it: downloads run for minutes and
   * closing the settings page must not cancel one. Concurrent calls for the
   * same model join the in-flight job rather than starting a second transfer.
   */
  download(model: LocalWhisperModelId): DownloadJob {
    this.assertRunning();
    if (this.removals.has(model)) {
      throw new SpeechToTextProviderError(
        'That model is being removed. Try again when removal finishes.',
      );
    }
    const existing = this.downloads.get(model);
    if (existing) {
      return existing;
    }

    const spec = findWhisperModel(model);
    if (!spec) {
      throw new SpeechToTextProviderError(`Unknown Whisper model: ${model}.`);
    }

    // Refuse before spending a gigabyte of the user's bandwidth on weights this
    // machine could never load.
    const unsupported = describeUnsupportedPlatform();
    if (unsupported) {
      throw new SpeechToTextProviderError(unsupported);
    }

    const job: DownloadJob = {
      promise: Promise.resolve(),
      controller: new AbortController(),
      loadedByFile: new Map(),
      currentFile: null,
      cancelled: false,
    };
    this.downloads.set(model, job);
    this.errors.delete(model);
    this.setReady(model, false);

    job.promise = this.runDownload(spec, job)
      .then(() => {
        this.assertDownloadActive(model, job);
        this.setReady(model, true);
        this.logger.log(`Local Whisper model ready model=${model}`);
      })
      .catch((error: unknown) => {
        if (job.cancelled || this.stopping) {
          this.errors.delete(model);
          this.logger.log(`Local Whisper download cancelled model=${model}`);
          return;
        }
        const message = describeError(error);
        this.errors.set(model, message);
        this.logger.warn(
          `Local Whisper download failed model=${model} message=${message}`,
        );
      })
      .finally(() => {
        if (this.downloads.get(model) === job) this.downloads.delete(model);
        void this.emitStatus(true);
      });

    void this.emitStatus(true);
    return job;
  }

  /**
   * Stops an in-flight download and removes what it had written. Partial files
   * are already excluded from readiness by the marker, but leaving hundreds of
   * megabytes behind after an explicit cancel would be its own surprise.
   */
  async cancelDownload(model: LocalWhisperModelId): Promise<void> {
    this.assertRunning();
    const removal = this.removals.get(model);
    if (removal) return removal;
    const job = this.downloads.get(model);
    if (!job) {
      return;
    }

    job.cancelled = true;
    job.controller.abort();
    // Reserve removal before awaiting the cancelled job, so another download
    // cannot acquire the same files between cancellation and deletion.
    await this.removeModel(model, job);
  }

  /** Deletes a model's weights from disk. */
  async remove(model: LocalWhisperModelId): Promise<void> {
    this.assertRunning();
    return this.removeModel(model);
  }

  private removeModel(
    model: LocalWhisperModelId,
    cancelledJob?: DownloadJob,
  ): Promise<void> {
    const existing = this.removals.get(model);
    if (existing) return existing;
    const spec = findWhisperModel(model);
    if (!spec) {
      return Promise.resolve();
    }
    if (
      this.downloads.has(model) &&
      this.downloads.get(model) !== cancelledJob
    ) {
      throw new SpeechToTextProviderError(
        'That model is still downloading. Cancel the download first.',
      );
    }

    const removal = this.runExclusive(async () => {
      // Cancellation checks in runDownload prevent it from queuing a new load
      // after this reservation. An already queued validation precedes us.
      await cancelledJob?.promise;
      if (this.loadedModel === model) await this.evictPipeline();
      this.setReady(model, false);
      await rm(join(this.cacheDir, ...spec.repo.split('/')), {
        recursive: true,
        force: true,
      });
      this.errors.delete(model);
    })
      .catch((error: unknown) => {
        this.errors.set(model, describeError(error));
        throw error;
      })
      .finally(async () => {
        this.removals.delete(model);
        await this.emitStatus(true);
      });
    this.removals.set(model, removal);
    return removal;
  }

  /**
   * Runs Whisper on 16 kHz mono audio. Inference itself happens on ONNX
   * Runtime's own thread pool, but the token loop between calls runs here, so
   * requests are serialized to keep one dictation from starving another.
   */
  async transcribe(input: LocalWhisperTranscribeInput): Promise<string> {
    this.assertRunning();
    throwIfTranscriptionAborted(input.signal);
    return this.runExclusive(() => this.runTranscription(input));
  }

  private assertRunning(): void {
    if (this.stopping) {
      throw new SpeechToTextProviderError(
        'The local speech engine is shutting down.',
      );
    }
  }

  private assertDownloadActive(
    model: LocalWhisperModelId,
    job: DownloadJob,
  ): void {
    if (this.stopping || job.cancelled || this.downloads.get(model) !== job) {
      throw new DownloadCancelled();
    }
  }

  private setReady(model: LocalWhisperModelId, ready: boolean): void {
    this.readinessGeneration += 1;
    this.readyCache.set(model, ready);
  }

  /**
   * Queues `task` behind anything else using the pipeline. The queue survives a
   * failing task — a rejection must not stop later work — and never keeps an
   * unhandled rejection on the shared tail.
   */
  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.pipelineQueue.then(task, task);
    this.pipelineQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async runTranscription(
    input: LocalWhisperTranscribeInput,
  ): Promise<string> {
    this.assertRunning();
    throwIfTranscriptionAborted(input.signal);
    const unsupported = describeUnsupportedPlatform();
    if (unsupported) {
      throw new SpeechToTextProviderError(unsupported);
    }
    if (!(await this.isReady(input.model))) {
      const spec = findWhisperModel(input.model);
      throw new SpeechToTextProviderError(
        `${spec?.label ?? input.model} is not downloaded yet. Download it in Settings.`,
      );
    }

    const transcriber = await this.loadPipeline(input.model);

    try {
      this.assertRunning();
      throwIfTranscriptionAborted(input.signal);
      const language = await this.resolveLanguage(transcriber, input);
      this.assertRunning();
      throwIfTranscriptionAborted(input.signal);
      const output = await transcriber(input.samples, {
        // Whisper only sees 30 s at a time; chunking with an overlap lets a
        // long dictation through without clipping words at the seams.
        chunk_length_s: 30,
        stride_length_s: 5,
        return_timestamps: false,
        ...(language ? { language } : {}),
      });

      throwIfTranscriptionAborted(input.signal);
      return typeof output.text === 'string' ? output.text.trim() : '';
    } catch (error) {
      if (error instanceof SpeechToTextProviderError) throw error;
      throw new SpeechToTextProviderError(
        `Local transcription failed: ${describeError(error)}`,
      );
    } finally {
      // Started only once inference is done: arming it beforehand would let the
      // idle timer dispose the pipeline underneath a dictation that simply took
      // longer than the timeout.
      this.scheduleEviction();
    }
  }

  /**
   * Which single language token to decode with.
   *
   * Whisper takes exactly one, so allowing several languages cannot mean
   * decoding them together — it means detecting which one this recording is in
   * before transcribing. A lone choice skips the detection pass entirely, so
   * the common "always French" setup pays nothing for the feature.
   */
  private async resolveLanguage(
    transcriber: WhisperPipeline,
    input: LocalWhisperTranscribeInput,
  ): Promise<string | null> {
    if (input.languages.length === 1) {
      return input.languages[0]!;
    }

    const detected = await this.detectLanguage(
      transcriber,
      input.samples,
      input.languages,
    );
    // Falling back to the first choice rather than to nothing: Transformers.js
    // has no detection of its own and silently decodes as English when handed
    // no language, which is the wrong guess for everyone who set this up.
    return detected ?? input.languages[0] ?? null;
  }

  /**
   * Asks the model for the one token it puts in front of a transcript: its
   * guess at the spoken language. Restricting the candidates — suppressing
   * every language the user did not allow — is what makes this usable, since
   * choosing between two known languages is a far easier call than ranking all
   * ninety-nine, which the tiny and base builds do badly.
   *
   * Returns `null` when detection is not possible or produced something that
   * is not a language, leaving the caller to fall back.
   */
  private async detectLanguage(
    transcriber: WhisperPipeline,
    samples: Float32Array,
    candidates: string[],
  ): Promise<string | null> {
    const generationConfig = transcriber.model?.generation_config;
    const generate = transcriber.model?.generate;
    const processor = transcriber.processor;
    const startToken = generationConfig?.decoder_start_token_id;
    const langToId = generationConfig?.lang_to_id;

    if (
      !generationConfig ||
      typeof generate !== 'function' ||
      typeof processor !== 'function' ||
      typeof startToken !== 'number' ||
      !langToId
    ) {
      // An English-only build has no language table, and a future Transformers
      // release may move these; either way, transcription still works.
      return null;
    }

    const codeByToken = new Map<number, string>();
    for (const [token, id] of Object.entries(langToId)) {
      const code = LANGUAGE_TOKEN.exec(token)?.[1];
      if (code && typeof id === 'number') {
        codeByToken.set(id, code);
      }
    }

    const allowed = new Set(candidates);
    const suppressed = candidates.length
      ? [...codeByToken]
          .filter(([, code]) => !allowed.has(code))
          .map(([id]) => id)
      : [];
    if (candidates.length && suppressed.length === codeByToken.size) {
      // Every candidate is unknown to this tokenizer; suppressing the whole
      // table would leave the model nothing to answer with.
      return null;
    }

    try {
      const window =
        samples.length > LANGUAGE_DETECTION_SAMPLES
          ? samples.subarray(0, LANGUAGE_DETECTION_SAMPLES)
          : samples;
      const features = await processor(window);

      const output = await generate.call(transcriber.model, {
        inputs: features.input_features,
        // Only the start token: leaving the language out of the decoder prompt
        // is precisely what makes the model predict it as the first token.
        decoder_input_ids: [startToken],
        max_new_tokens: 1,
        suppress_tokens: [
          ...(generationConfig.suppress_tokens ?? []),
          ...suppressed,
        ],
      });

      const tokenId = lastGeneratedTokenId(output);
      const detected = tokenId === null ? null : codeByToken.get(tokenId);
      if (!detected) {
        this.logger.debug(
          `Language detection returned no language token (id=${tokenId ?? 'none'}).`,
        );
        return null;
      }
      this.logger.debug(
        `Detected dictation language=${detected} among=${candidates.join(',') || 'all'}`,
      );
      return detected;
    } catch (error) {
      // Never fatal: a failed guess just means transcribing with the fallback.
      this.logger.warn(
        `Language detection failed, falling back: ${describeError(error)}`,
      );
      return null;
    }
  }

  private async loadPipeline(
    model: LocalWhisperModelId,
  ): Promise<WhisperPipeline> {
    this.assertRunning();
    if (
      this.loadedModel === model &&
      this.pipelinePromise &&
      !this.pipelineNeedsDisposal
    ) {
      return this.pipelinePromise;
    }

    // Switching models: release the old weights before allocating new ones.
    await this.evictPipeline();
    this.assertRunning();

    const spec = findWhisperModel(model);
    if (!spec) {
      throw new SpeechToTextProviderError(`Unknown Whisper model: ${model}.`);
    }

    this.loadedModel = model;
    this.pipelinePromise = this.createPipeline(spec)
      .then((transcriber) => {
        this.pipelineLoaded = true;
        this.errors.delete(model);
        return transcriber;
      })
      .catch((error: unknown) => {
        // A failed load must not be cached, or every later attempt returns the
        // same rejected promise until the process restarts.
        this.loadedModel = null;
        this.pipelinePromise = null;
        this.pipelineLoaded = false;
        this.errors.set(model, describeError(error));
        throw error;
      });
    return this.pipelinePromise;
  }

  private async createPipeline(
    spec: LocalWhisperModelSpec,
  ): Promise<WhisperPipeline> {
    const { pipeline } = await this.loadTransformers();
    this.assertRunning();
    const startedAt = Date.now();

    const transcriber = (await pipeline(
      'automatic-speech-recognition',
      spec.repo,
      { dtype: 'q8', device: 'cpu' },
    )) as unknown as WhisperPipeline;

    this.logger.log(
      `Loaded local Whisper model=${spec.id} elapsedMs=${Date.now() - startedAt}`,
    );
    return transcriber;
  }

  /**
   * Loads Transformers.js on first use. It pulls in ONNX Runtime's native
   * binding, which is tens of megabytes of process memory, so an install that
   * never dictates locally never pays for it.
   */
  private async loadTransformers(): Promise<TransformersModule> {
    if (this.transformersPromise) {
      return this.transformersPromise;
    }

    // Guarded again here so the success path below cannot clear a
    // platform-support message by loading something that was never going to.
    const unsupported = describeUnsupportedPlatform();
    if (unsupported) {
      throw new SpeechToTextProviderError(unsupported);
    }

    this.transformersPromise = (async () => {
      const component = await runtimeComponents.ensure('onnx').catch((error: unknown) => {
        this.transformersPromise = null;
        // A temporary release download failure must leave local model setup retryable.
        throw new SpeechToTextProviderError(describeError(error));
      });
      try {
        const require = createRequire(__filename);
        const transformers = component
          ? (require(join(getBackendRuntimeRoot(), 'whisper.cjs')) as (onnx: unknown) => TransformersModule)(
              require(join(component, 'node_modules', 'onnxruntime-node')),
            )
          : (await import('@huggingface/transformers')) as unknown as TransformersModule;

        transformers.env.cacheDir = this.cacheDir;
        // Resolve strictly through our cache directory. Transformers.js
        // otherwise probes a `./models` path first, which would make "is this
        // downloaded" depend on the process's working directory.
        transformers.env.allowLocalModels = false;
        transformers.env.useFSCache = true;
        // Any file the pipeline wants beyond the ones downloaded above must go
        // through the same mirror, or a locked-down host fails at load time
        // having succeeded at download time.
        transformers.env.remoteHost = resolveHfEndpoint();

        this.engineError = null;
        return transformers;
      } catch (error) {
        this.engineError = `The local speech engine could not start: ${describeError(error)}`;
        this.transformersPromise = null;
        this.logger.error(this.engineError);
        throw new SpeechToTextProviderError(this.engineError);
      }
    })();

    return this.transformersPromise;
  }

  private scheduleEviction(): void {
    if (this.stopping) return;
    if (this.evictTimer) {
      clearTimeout(this.evictTimer);
    }
    this.evictTimer = setTimeout(() => {
      // Through the queue: a dictation that started between the timer being
      // armed and it firing must finish before the weights are released.
      void this.runExclusive(() => this.evictPipeline()).catch(
        (error: unknown) => {
          this.logger.warn(
            `Local Whisper eviction failed: ${describeError(error)}`,
          );
        },
      );
    }, PIPELINE_IDLE_EVICT_MS);
    // Never hold the process open just to expire a cache entry.
    this.evictTimer.unref?.();
  }

  private async evictPipeline(): Promise<void> {
    if (this.evictTimer) {
      clearTimeout(this.evictTimer);
      this.evictTimer = null;
    }

    const pending = this.pipelinePromise;
    if (!pending) {
      return;
    }

    // A rejected load has nothing to release. A failed native dispose must
    // propagate, so callers cannot delete files or load over a live pipeline.
    const transcriber = await pending.catch(() => null);
    try {
      await transcriber?.dispose?.();
    } catch (error) {
      this.pipelineNeedsDisposal = true;
      throw error;
    }
    this.pipelinePromise = null;
    this.loadedModel = null;
    this.pipelineLoaded = false;
    this.pipelineNeedsDisposal = false;
  }

  private async runDownload(
    spec: LocalWhisperModelSpec,
    job: DownloadJob,
  ): Promise<void> {
    this.assertDownloadActive(spec.id, job);
    const modelDir = join(this.cacheDir, ...spec.repo.split('/'));
    await mkdir(modelDir, { recursive: true });
    this.assertDownloadActive(spec.id, job);
    await rm(join(modelDir, COMPLETE_MARKER), { force: true });

    // Weights first: they are the slow part, and a user watching the bar wants
    // it to reflect the download they are actually waiting on.
    for (const file of [...WHISPER_ONNX_FILES, ...WHISPER_SUPPORT_FILES]) {
      this.assertDownloadActive(spec.id, job);

      const optional = !WHISPER_ONNX_FILES.includes(
        file as (typeof WHISPER_ONNX_FILES)[number],
      );
      job.currentFile = file;
      await this.fetchFile(spec, file, job, optional);
    }

    job.currentFile = null;
    this.assertDownloadActive(spec.id, job);

    // Proves the files on disk actually produce a working pipeline before this
    // model is advertised as ready, and leaves it warm for the first dictation.
    //
    // Queued rather than called directly: loading a different model evicts the
    // resident one, and a background download finishing mid-dictation would
    // otherwise dispose the weights that dictation is using.
    await this.runExclusive(async () => {
      this.assertDownloadActive(spec.id, job);
      try {
        await this.loadPipeline(spec.id);
        this.assertDownloadActive(spec.id, job);
        await writeFile(join(modelDir, COMPLETE_MARKER), spec.repo, 'utf8');
        this.assertDownloadActive(spec.id, job);
        this.scheduleEviction();
      } catch (error) {
        await rm(join(modelDir, COMPLETE_MARKER), { force: true });
        if (this.loadedModel === spec.id) await this.evictPipeline();
        throw error;
      }
    });
  }

  /**
   * Streams one file into the layout Transformers.js reads
   * (`<cacheDir>/<repo>/<file>`), writing through a temporary name so an
   * interrupted transfer can never be mistaken for a complete file.
   */
  private async fetchFile(
    spec: LocalWhisperModelSpec,
    file: string,
    job: DownloadJob,
    optional: boolean,
  ): Promise<void> {
    const destination = join(
      this.cacheDir,
      ...spec.repo.split('/'),
      ...file.split('/'),
    );
    if (await exists(destination)) {
      // Already cached from an earlier attempt; count it so resuming a failed
      // download does not restart the progress bar at zero.
      const stats = await stat(destination);
      job.loadedByFile.set(file, stats.size);
      this.emitProgress(job);
      return;
    }

    const endpoint = resolveHfEndpoint();
    const url = `${endpoint}/${spec.repo}/resolve/main/${file}`;
    let response: Response;
    try {
      response = await fetch(url, { signal: job.controller.signal });
    } catch (error) {
      if (job.cancelled) {
        throw new DownloadCancelled();
      }
      throw new SpeechToTextProviderError(
        `Could not reach ${endpoint}: ${describeError(error)}`,
      );
    }

    if (job.cancelled || this.stopping) {
      void response.body?.cancel().catch(() => undefined);
      throw new DownloadCancelled();
    }

    if (response.status === 404 && optional) {
      void response.body?.cancel().catch(() => undefined);
      // Not every repo ships every config file; the pipeline copes, and
      // treating it as fatal would block otherwise-usable models.
      return;
    }
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      throw new SpeechToTextProviderError(
        `Downloading ${file} failed with HTTP ${response.status}.`,
      );
    }

    await mkdir(dirname(destination), { recursive: true });
    const temporary = `${destination}.part`;

    let loaded = 0;
    const body = Readable.fromWeb(
      response.body as Parameters<typeof Readable.fromWeb>[0],
    );
    body.on('data', (chunk: Buffer) => {
      loaded += chunk.length;
      job.loadedByFile.set(file, loaded);
      this.emitProgress(job);
    });

    try {
      await streamPipeline(body, createWriteStream(temporary), {
        signal: job.controller.signal,
      });
      this.assertDownloadActive(spec.id, job);
      await rename(temporary, destination);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (job.cancelled) {
        throw new DownloadCancelled();
      }
      throw new SpeechToTextProviderError(
        `Downloading ${file} failed: ${describeError(error)}`,
      );
    }
  }

  private async describe(
    spec: LocalWhisperModelSpec,
  ): Promise<LocalWhisperModelState> {
    const job = this.downloads.get(spec.id);
    const error = this.errors.get(spec.id) ?? null;
    const ready = job ? false : await this.isReady(spec.id);

    const loadedBytes = job ? sumLoaded(job) : 0;
    return {
      ...spec,
      status: job
        ? 'downloading'
        : error
          ? 'error'
          : ready
            ? 'ready'
            : 'not-downloaded',
      loadedBytes,
      progress: job
        ? Math.min(1, loadedBytes / spec.downloadBytes)
        : ready
          ? 1
          : 0,
      currentFile: job?.currentFile ?? null,
      error,
      loadedInMemory: this.pipelineLoaded && this.loadedModel === spec.id,
    };
  }

  private async hasCompleteDownload(
    spec: LocalWhisperModelSpec,
  ): Promise<boolean> {
    const modelDir = join(this.cacheDir, ...spec.repo.split('/'));
    if (!(await exists(join(modelDir, COMPLETE_MARKER)))) {
      return false;
    }

    const weights = await Promise.all(
      WHISPER_ONNX_FILES.map((file) =>
        exists(join(modelDir, ...file.split('/'))),
      ),
    );
    return weights.every(Boolean);
  }

  /**
   * Throttled globally rather than per model: each emission carries a full
   * status snapshot covering every model, so one is enough for all of them.
   */
  private emitProgress(job: DownloadJob): void {
    if (job.cancelled || this.stopping) {
      return;
    }
    const now = Date.now();
    if (now - this.lastEmitAt < PROGRESS_EMIT_INTERVAL_MS) {
      return;
    }
    this.lastEmitAt = now;
    void this.emitStatus(false);
  }

  private async emitStatus(force: boolean): Promise<void> {
    if (this.stopping) return;
    if (force) {
      this.lastEmitAt = Date.now();
    }
    if (this.changesSubject.observed) {
      try {
        const status = await this.getStatus();
        if (!this.stopping) this.changesSubject.next(status);
      } catch (error) {
        if (!this.stopping) {
          this.logger.warn(
            `Local Whisper status failed: ${describeError(error)}`,
          );
        }
      }
    }
  }
}

/** Internal signal; never surfaced to the client as an error. */
class DownloadCancelled extends Error {
  constructor() {
    super('Download cancelled.');
    this.name = 'DownloadCancelled';
  }
}

type TransformersModule = {
  pipeline: (
    task: string,
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  env: {
    cacheDir: string | null;
    allowLocalModels: boolean;
    useFSCache: boolean;
    remoteHost: string;
  };
};

function sumLoaded(job: DownloadJob): number {
  let total = 0;
  for (const bytes of job.loadedByFile.values()) {
    total += bytes;
  }
  return total;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return String(error);
}
