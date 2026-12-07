export const DEFAULT_CLAUDE_SESSION_SURFACE = 'claude-ui';
export const DEFAULT_AGENT_PROVIDER = 'claude';

/** Elapsed hours per response; zero disables the limit. */
export const DEFAULT_RUN_TIME_LIMIT_HOURS = 0;
export const MAX_RUN_TIME_LIMIT_HOURS = 168;

export const CLAUDE_SESSION_SURFACES = ['claude-ui', 'tui'] as const;

export const DEFAULT_AGENT_PROVIDERS = [
  'claude',
  'codex',
  'pi',
  'opencode',
] as const;

export type DefaultClaudeSessionSurface =
  (typeof CLAUDE_SESSION_SURFACES)[number];
export type DefaultAgentProvider = (typeof DEFAULT_AGENT_PROVIDERS)[number];

export interface SessionToolbarButtonSetting {
  id: string;
  visible: boolean;
}

/**
 * How many worktrees a single repo may hold before creating one more needs an
 * explicit human go-ahead.
 *
 * Counts the repo's *pool* worktrees only — its own main working tree is never
 * "created" by elevenex and so never counts against the cap. Reaching the cap
 * is not a hard stop: an agent must ask the human first (and exhaust reuse),
 * and the UI asks for a confirmation, but a confirmed creation always goes
 * through. Disk and `git worktree add` on a multi-thousand-file repo are the
 * cost being bounded here, not correctness.
 */
export const DEFAULT_MAX_WORKTREES_PER_REPO = 5;

/** Stored value that turns the cap off entirely. */
export const UNLIMITED_WORKTREES_PER_REPO = 0;

/** Upper bound accepted from the API — a typo'd 5000 is never intentional. */
export const MAX_WORKTREES_PER_REPO_CEILING = 100;

/**
 * Per-provider preference maps (`{"claude":"opus","codex":"gpt-5.5"}`). Keys are
 * agent provider ids and values are opaque provider-defined identifiers, so a
 * newly released model — or a provider we don't know about yet — is storable
 * without a migration or a code change. A missing key means "defer to whatever
 * the provider itself defaults to".
 */
export type AgentProviderPreferenceMap = Record<string, string>;

/**
 * Patch shape for the maps above. A `null` value clears that provider's entry;
 * omitted providers keep their current value, so two clients editing different
 * providers can't clobber each other.
 */
export type AgentProviderPreferencePatch = Record<string, string | null>;

export interface AgentModelPreset {
  id: string;
  name: string;
  provider: string;
  model: string | null;
  reasoningEffort: string | null;
  fastMode?: boolean;
  isDefault?: boolean;
}

export const MAX_AGENT_MODEL_PRESETS = 24;
export const MAX_AGENT_MODEL_PRESET_NAME_LENGTH = 48;

/** Resolved startup defaults for one provider. */
export interface AgentProviderDefaults {
  model: string | null;
  reasoningEffort: string | null;
  fastMode?: boolean;
}

/** A recent choice, kept separately from explicitly configured defaults. */
export interface LastUsedAgentConfig extends AgentProviderDefaults {
  provider: DefaultAgentProvider;
  fastMode: boolean;
}

/** Keys must look like provider ids; values are provider-defined identifiers. */
export const AGENT_PROVIDER_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const MAX_AGENT_PREFERENCE_VALUE_LENGTH = 200;
export const MAX_AGENT_PREFERENCE_ENTRIES = 32;

/**
 * Whisper builds the local engine can run. These are persisted setting values,
 * so ids are stable strings rather than Hugging Face repo names — the repo, the
 * download size and the label live in the speech-to-text module's catalog and
 * can change without a migration.
 */
export const LOCAL_WHISPER_MODELS = [
  'tiny',
  'base',
  'small',
  'large-v3-turbo',
] as const;
export type LocalWhisperModelId = (typeof LOCAL_WHISPER_MODELS)[number];

export const DEFAULT_LOCAL_WHISPER_MODEL: LocalWhisperModelId = 'small';

export const SPEECH_TO_TEXT_PROVIDERS = [
  'local-whisper',
  'elevenlabs',
  'openai-compatible',
  'openrouter',
] as const;
export type SpeechToTextProviderId = (typeof SPEECH_TO_TEXT_PROVIDERS)[number];

/**
 * Providers that transcribe on this machine. They need no API key, so the
 * "is dictation usable" check must not demand one — readiness for these is
 * instead "are the model weights on disk", which the local engine reports.
 */
export const OFFLINE_SPEECH_TO_TEXT_PROVIDERS: readonly SpeechToTextProviderId[] =
  ['local-whisper'];

export function speechProviderRequiresApiKey(
  provider: SpeechToTextProviderId,
): boolean {
  return !OFFLINE_SPEECH_TO_TEXT_PROVIDERS.includes(provider);
}

/**
 * How the raw transcript is cleaned up before it reaches the textarea.
 * - `off`: insert exactly what the STT provider returned.
 * - `session-harness`: reuse the agent provider the current session is running
 *   on, with that provider's configured default model.
 * - `fixed`: an explicit provider + model the user pinned in settings.
 */
export const SPEECH_CLEANUP_MODES = [
  'off',
  'session-harness',
  'fixed',
] as const;
export type SpeechCleanupMode = (typeof SPEECH_CLEANUP_MODES)[number];

/**
 * Cap on `SpeechToTextSettings.languages`. Each extra candidate makes the
 * detection pass less decisive, and past a handful the user is better served
 * by free detection.
 */
export const MAX_SPEECH_LANGUAGES = 5;

/** ISO-639-1, plus the three-letter codes Whisper uses (`yue`, `haw`, …). */
const SPEECH_LANGUAGE_CODE = /^[a-z]{2,3}$/;

export function isSpeechLanguageCode(value: unknown): value is string {
  return typeof value === 'string' && SPEECH_LANGUAGE_CODE.test(value);
}

/**
 * The single code to hand a provider that only accepts one. Deliberately
 * `null` when several are configured: a provider with real auto-detect does
 * better guessing than we do forcing the first entry on it.
 */
export function soleSpeechLanguage(languages: string[]): string | null {
  return languages.length === 1 ? languages[0]! : null;
}

export interface SpeechToTextSettings {
  enabled: boolean;
  provider: SpeechToTextProviderId;
  /** Only meaningful for `openai-compatible`; `null` means api.openai.com. */
  baseUrl: string | null;
  /**
   * Which on-disk Whisper build `local-whisper` runs. Kept separate from
   * `model` so switching to a cloud provider and back does not lose the
   * downloaded model the user picked — the weights stay on disk either way.
   */
  localModel: LocalWhisperModelId;
  /** `null` means "use this provider's default model". */
  model: string | null;
  /**
   * ISO-639 codes the speaker may use, most likely first.
   *
   * Whisper puts exactly one language token in the decoder prompt, so this is
   * not "transcribe several languages at once" — it is the set the engine is
   * allowed to choose between, per 30 s window:
   * - `[]`      — detect freely.
   * - `['fr']`  — force French; no detection pass, so no extra latency.
   * - `['fr', 'en']` — detect, but only among these; the first is the fallback
   *   when detection lands outside the set. Far more reliable on the small
   *   local builds than choosing between all 99 languages.
   *
   * The cloud providers take a single code, so they receive one only when
   * exactly one is listed; with several, their own auto-detect is used instead.
   */
  languages: string[];
  /** Bias transcription towards repo/branch/file names. */
  keytermsEnabled: boolean;
  cleanupMode: SpeechCleanupMode;
  /** Only read when `cleanupMode` is `fixed`. */
  cleanupProvider: DefaultAgentProvider | null;
  cleanupModel: string | null;
  /** Submit the composer automatically once a transcript lands. */
  autoSend: boolean;
  /** Stop recording after a short pause instead of waiting for a click. */
  silenceAutoStop: boolean;
}

export const DEFAULT_SPEECH_TO_TEXT_SETTINGS: SpeechToTextSettings = {
  enabled: true,
  // Runs on this machine and costs nothing, so it is the only provider that
  // works before the user has pasted a key anywhere.
  provider: 'local-whisper',
  baseUrl: null,
  localModel: DEFAULT_LOCAL_WHISPER_MODEL,
  model: null,
  languages: [],
  keytermsEnabled: true,
  cleanupMode: 'off',
  cleanupProvider: null,
  cleanupModel: null,
  autoSend: false,
  silenceAutoStop: true,
};

/** Used when `SpeechToTextSettings.model` is `null`. */
export const DEFAULT_SPEECH_TO_TEXT_MODELS: Record<
  SpeechToTextProviderId,
  string
> = {
  // Unused for the local engine, whose build is chosen by `localModel`; kept so
  // the record stays exhaustive over the provider union.
  'local-whisper': DEFAULT_LOCAL_WHISPER_MODEL,
  elevenlabs: 'scribe_v2',
  'openai-compatible': 'gpt-4o-transcribe',
  openrouter: 'google/gemini-2.5-flash',
};

export const DEFAULT_OPENAI_COMPATIBLE_BASE_URL = 'https://api.openai.com/v1';

export const MAX_SPEECH_SETTING_VALUE_LENGTH = 400;

export interface AppSettings {
  defaultClaudeSessionSurface: DefaultClaudeSessionSurface;
  defaultAgentProvider: DefaultAgentProvider;
  sessionToolbarButtons: SessionToolbarButtonSetting[] | null;
  defaultModelByProvider: AgentProviderPreferenceMap;
  defaultReasoningEffortByProvider: AgentProviderPreferenceMap;
  agentModelPresets: AgentModelPreset[];
  /** Worktrees allowed per repo before creation needs confirming; 0 = no cap. */
  maxWorktreesPerRepo: number;
  leadsMaxRunningAgents?: number;
  runTimeLimitHours: number;
  speechToText: SpeechToTextSettings;
  /**
   * Whether a dictation key is available (from the database or the
   * environment). The key itself is never returned by the API.
   */
  speechToTextApiKeyConfigured: boolean;
  /** True when the key comes from the environment, so the UI can say it is not editable here. */
  speechToTextApiKeyFromEnv: boolean;
  /**
   * Whether the selected dictation provider needs a key at all. False for the
   * local engine, whose readiness is "the weights are downloaded" instead.
   */
  speechToTextRequiresApiKey: boolean;
  onboardingCompletedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface UpdateAppSettingsInput {
  defaultClaudeSessionSurface?: DefaultClaudeSessionSurface;
  defaultAgentProvider?: DefaultAgentProvider;
  sessionToolbarButtons?: SessionToolbarButtonSetting[] | null;
  defaultModelByProvider?: AgentProviderPreferencePatch | null;
  defaultReasoningEffortByProvider?: AgentProviderPreferencePatch | null;
  agentModelPresets?: AgentModelPreset[];
  /** `0` clears the cap; omitted keeps the stored value. */
  maxWorktreesPerRepo?: number;
  leadsMaxRunningAgents?: number;
  runTimeLimitHours?: number;
  /** Partial patch; omitted keys keep their stored value. */
  speechToText?: Partial<SpeechToTextSettings> | null;
  /** `undefined` keeps the stored key, `null`/`''` clears it. */
  speechToTextApiKey?: string | null;
}

export interface CompleteOnboardingInput {
  defaultAgentProvider: DefaultAgentProvider;
  defaultClaudeSessionSurface?: DefaultClaudeSessionSurface;
}
