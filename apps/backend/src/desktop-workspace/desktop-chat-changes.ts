import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { SessionChatChangeSource, SessionChatChangeSummary } from '@elevenex/shared';
import type { AgentTranscriptItem } from '../agent-runtime/agent-runtime.types.js';
import {
  UNKNOWN_IGNORED_FILE_BASELINE,
  computeTurnChangeDetailsFromItems,
  reconcileCapturedChanges,
  type TurnChangedFile,
  type TurnChangeDetails,
} from '../agent-runtime/turn-change-stats.js';
import { chatItemFailed, commandExecution, record } from './desktop-chat-tool-outcome.js';
import { ChatToolLinks } from './desktop-chat-tool-links.js';
import { reviewEvidence } from '../agent-runtime/turn-change-evidence.js';
import { startsChatTurn } from './desktop-chat-turn-boundary.js';

const fileTools = new Set(['write', 'edit', 'file_changes', 'notebook_edit', 'bash']);

export function changedFile(file: TurnChangedFile) {
  return {
    path: file.path.slice(0, 1000),
    status:
      file.status === 'created'
        ? ('A' as const)
        : file.status === 'deleted'
          ? ('D' as const)
          : ('M' as const),
    add: file.additions,
    del: file.deletions,
  };
}
function sharedChanges(details: TurnChangeDetails) {
  return details.capture?.shared || details.filesChanged.some(file => file.attribution === 'shared')
    ? { shared: true as const } : {};
}

function evidenceMetadata(details: TurnChangeDetails): Pick<SessionChatChangeSummary, 'sources' | 'notice'> {
  if (!details.evidence) return {};
  const sources = details.evidence.sources ?? [...new Set(details.evidence.tools.map(tool => tool.kind))];
  const notice = [details.capture?.message, details.evidence.partial ? 'Some tool changes could not be captured.' : undefined].filter(Boolean).join(' ');
  return { ...(sources.length ? { sources } : {}), ...(notice ? { notice } : {}) };
}

export function changeSummary(details: TurnChangeDetails | null | undefined, limit = 200): SessionChatChangeSummary | undefined {
  if (!details) return undefined;
  const files = details.evidence
    ? details.filesChanged.filter(file => file.diffUnavailable !== UNKNOWN_IGNORED_FILE_BASELINE)
    : details.filesChanged;
  const total = details.summaryOnly ? details.files : files.length;
  const lineTotals = details.summaryOnly && total > limit
    ? { add: details.additions, del: details.deletions }
    : files.length > limit ? files.reduce((totals, file) => {
    totals.add += file.additions;
    totals.del += file.deletions;
    return totals;
  }, { add: 0, del: 0 }) : undefined;
  return { files: files.slice(0, limit).map(changedFile), total,
    ...(lineTotals ? { lineTotals } : {}), ...sharedChanges(details), ...evidenceMetadata(details) };
}

/** Never run fallback diff computation on unbounded provider tool arguments. */
export function toolChanges(
  call: AgentTranscriptItem,
  result: AgentTranscriptItem,
) {
  if (
    chatItemFailed(result, commandExecution(result, call)) ||
    !fileTools.has(call.toolKind ?? '') ||
    (call.toolKind === 'bash' && !record(result.providerToolResult).bashEditDiff)
  )
    return null;
  if (
    JSON.stringify(call.toolInput ?? '').length > 32000 ||
    JSON.stringify(result.providerToolResult ?? '').length > 32000
  )
    return null;
  return computeTurnChangeDetailsFromItems([call, result]);
}

function verifiedCapture(snapshot: AgentTranscriptItem): AgentTranscriptItem {
  const capture = snapshot.turnChanges;
  if (!capture?.filesChanged.some(file => file.diffUnavailable === UNKNOWN_IGNORED_FILE_BASELINE)) return snapshot;
  // A watcher notification with no starting state cannot establish a net
  // change. Leave this path available for corroboration by native tool edits.
  return { ...snapshot, turnChanges: {
    ...capture,
    filesChanged: capture.filesChanged.filter(file => file.diffUnavailable !== UNKNOWN_IGNORED_FILE_BASELINE),
  } };
}

/** Reconcile metadata without rerunning provider diffs on every streamed token. */
export function capturedChangeSummary(
  snapshot: AgentTranscriptItem,
  summaries: readonly ReturnType<typeof changeSummary>[],
) {
  const files = new Map<string, TurnChangedFile>();
  for (const summary of summaries)
    for (const file of summary?.files ?? []) {
      const previous = files.get(file.path);
      files.set(file.path, {
        path: file.path,
        status:
          file.status === 'A'
            ? 'created'
            : file.status === 'D'
              ? 'deleted'
              : 'modified',
        additions: file.add + (previous?.additions ?? 0),
        deletions: file.del + (previous?.deletions ?? 0),
        hunks: [],
      });
    }
  const filesChanged = [...files.values()];
  const summary = (
    changeSummary(
      reconcileCapturedChanges(
        {
          files: filesChanged.length,
          additions: 0,
          deletions: 0,
          filesChanged,
        },
        [verifiedCapture(snapshot)],
      ),
    ) ?? { files: [], total: 0 }
  );
  return summaries.some(edit => edit?.shared) ? { ...summary, shared: true as const } : summary;
}

function nativeChanges(turn: readonly AgentTranscriptItem[]) {
  const links = new ChatToolLinks(turn);
  const pairs: AgentTranscriptItem[] = [];
  let budget = 256 * 1024;
  for (const call of turn) {
    if (call.kind !== 'tool_use') continue;
    if (pairs.length >= 640) break;
    // Older records can still identify the editor by its provider name.
    if (call.toolKind && call.toolKind !== 'unknown' && !fileTools.has(call.toolKind)) continue;
    const result = links.peer(call);
    if (!result || chatItemFailed(call) || chatItemFailed(result, commandExecution(result, call))) continue;
    if (call.toolKind === 'bash' && !record(result.providerToolResult).bashEditDiff) continue;
    const size = Buffer.byteLength(JSON.stringify(call.toolInput ?? ''));
    if (size > 32000 || size > budget) continue;
    budget -= size;
    pairs.push(call, {
      ...result,
      content: result.content?.slice(0, 32000),
      providerToolResult:
        JSON.stringify(result.providerToolResult ?? '').length <= 32000
          ? result.providerToolResult
          : undefined,
    });
  }
  return computeTurnChangeDetailsFromItems(pairs);
}

function mergeCapturedFile(earlier: TurnChangedFile, later: TurnChangedFile): TurnChangedFile {
  return {
    ...earlier, ...later,
    // A file created by an earlier run is still new to the turn after later edits.
    status: earlier.status === 'created' && later.status === 'modified' ? 'created' : later.status,
    additions: earlier.additions + later.additions,
    deletions: earlier.deletions + later.deletions,
    hunks: [...earlier.hunks, ...later.hunks],
  };
}

/**
 * Each provider run records a capture relative to its own starting worktree.
 * An agent message can continue a turn in another run, so the turn combines
 * its captures in order. A file edited by several runs keeps each run's hunks.
 */
export function combineTurnCaptures(captures: readonly TurnChangeDetails[]): TurnChangeDetails | undefined {
  if (captures.length <= 1) return captures[0];
  const files = new Map<string, TurnChangedFile>();
  for (const [run, capture] of captures.entries())
    for (const file of capture.filesChanged) {
      // Hunk IDs are only unique within one capture.
      const scoped = { ...file, hunks: file.hunks.map(hunk => ({ ...hunk, id: run + ':' + hunk.id })) };
      const earlier = files.get(file.path);
      files.set(file.path, earlier ? mergeCapturedFile(earlier, scoped) : scoped);
    }
  const filesChanged = [...files.values()];
  const changed = new Set(files.keys());
  const evidence = captures.every(capture => capture.evidence) ? {
    version: 1 as const,
    tools: captures.flatMap(capture => capture.evidence!.tools),
    ...(captures.some(capture => capture.evidence!.sources) ? {
      sources: [...new Set(captures.flatMap(capture => capture.evidence!.sources ?? []))],
    } : {}),
    ...(captures.some(capture => capture.evidence!.partial) ? { partial: true as const } : {}),
  } : undefined;
  const sized = captures.filter(capture => capture.capture);
  const latest = sized.at(-1)?.capture;
  const unchangedPaths = [...new Set(sized.flatMap(capture => capture.capture!.unchangedPaths ?? []))]
    .filter(path => !changed.has(path));
  const aliases = [...new Set(sized.flatMap(capture => capture.capture!.aliases ?? []))];
  const message = sized.find(capture => capture.capture!.message)?.capture!.message;
  // Summary-only captures carry totals for files beyond their bounded list.
  const omitted = captures.reduce((sum, capture) =>
    sum + (capture.summaryOnly ? Math.max(0, capture.files - capture.filesChanged.length) : 0), 0);
  return {
    files: filesChanged.length + omitted,
    additions: captures.reduce((sum, capture) => sum + capture.additions, 0),
    deletions: captures.reduce((sum, capture) => sum + capture.deletions, 0),
    filesChanged,
    ...(evidence ? { evidence } : {}),
    ...(captures.some(capture => capture.summaryOnly) ? { summaryOnly: true as const } : {}),
    ...(latest ? { capture: {
      root: latest.root,
      complete: sized.length === captures.length && sized.every(capture => capture.capture!.complete),
      shared: sized.some(capture => capture.capture!.shared),
      ...(message ? { message } : {}),
      ...(unchangedPaths.length ? { unchangedPaths } : {}),
      ...(aliases.length ? { aliases } : {}),
    } } : {}),
  };
}

function turnCapture(turn: readonly AgentTranscriptItem[]): AgentTranscriptItem | undefined {
  const captures = turn.filter(item => item.turnChanges).map(verifiedCapture);
  if (captures.length <= 1) return captures[0];
  return { ...captures.at(-1)!, turnChanges: combineTurnCaptures(captures.map(capture => capture.turnChanges!)) };
}

function turnChanges(turn: readonly AgentTranscriptItem[]) {
  const capture = turnCapture(turn);
  if (capture?.turnChanges?.evidence) return capture.turnChanges;
  return reconcileCapturedChanges(nativeChanges(turn), capture ? [capture] : []);
}

/** The compact and full transcript use the same reconciled change list as Review. */
export function summarizeTurnChanges(turn: readonly AgentTranscriptItem[], limit?: number): SessionChatChangeSummary | undefined {
  return changeSummary(turnChanges(turn), limit) ??
    (turn.some(item => item.turnChanges) ? { files: [], total: 0 } : undefined);
}
export interface ChangeLine {
  id: string;
  kind: 'context' | 'add' | 'del';
  oldNumber?: number;
  newNumber?: number;
  text: string;
  evidence?: string;
}
/** Linear patch decoding only; expensive diff generation already belongs to turn capture. */
function* fileLines(file: TurnChangedFile): Generator<ChangeLine> {
  for (const [index, hunk] of file.hunks.entries()) {
    const evidence = hunk.evidenceLabel ? { evidence: hunk.evidenceLabel } : {};
    let old =
      hunk.oldStartLine ??
      hunk.startLine ??
      (file.status === 'deleted' ? 1 : undefined);
    let next =
      hunk.newStartLine ??
      hunk.startLine ??
      (file.status === 'created' ? 1 : undefined);
    if (hunk.patch) {
      let inHunk = false;
      let lineIndex = 0;
      for (const text of hunk.patch.split('\n')) {
        const heading = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
        if (heading) {
          old = Number(heading[1]);
          next = Number(heading[2]);
          inHunk = true;
          continue;
        }
        if (
          (!inHunk && /^(diff |index |--- |\+\+\+ )/.test(text)) ||
          !/^[ +\-]/.test(text)
        )
          continue;
        const kind =
          text[0] === '+' ? 'add' : text[0] === '-' ? 'del' : 'context';
        yield {
          id: `${index}:${lineIndex++}`,
          ...evidence,
          kind,
          ...(kind !== 'add' && old !== undefined ? { oldNumber: old++ } : {}),
          ...(kind !== 'del' && next !== undefined
            ? { newNumber: next++ }
            : {}),
          text: text.slice(1, 4001),
        };
      }
    } else {
      for (const [kind, text] of [
        ['del', hunk.oldString],
        ['add', hunk.newString],
      ] as const) {
        const lines = text ? text.replace(/\n$/, '').split('\n') : [];
        for (const [lineIndex, line] of lines.entries())
          yield {
            id: `${index}:${kind}:${lineIndex}`,
            ...evidence,
            kind,
            ...(kind === 'del' && old !== undefined
              ? { oldNumber: old++ }
              : {}),
            ...(kind === 'add' && next !== undefined
              ? { newNumber: next++ }
              : {}),
            text: line.slice(0, 4000),
          };
      }
    }
  }
}

export interface PreparedTurnChanges {
  readonly turnId: string;
  readonly revision: string;
  readonly files: readonly TurnChangedFile[];
  readonly shared?: true;
  readonly details?: TurnChangeDetails;
  /** Captures whose saved summary must be replaced by full details for review. */
  readonly summaryMarkerIds: readonly string[];
  readonly evidenceFiles: Map<Exclude<SessionChatChangeSource, 'net'>, TurnChangedFile[]>;
}

export function prepareTurnChanges(
  items: readonly AgentTranscriptItem[],
  turnId: string,
  hydrated?: ReadonlyMap<string, TurnChangeDetails>,
): PreparedTurnChanges {
  const start = items.findIndex(
    (item) => item.id === turnId || `history-${item.id}` === turnId,
  );
  if (start < 0)
    throw new BadRequestException(
      'This reply is no longer available. Reopen the session.',
    );
  let end = start + 1;
  while (end < items.length && !startsChatTurn(items[end])) end++;
  const turn = items.slice(start, end).map(item => {
    const full = item.turnChanges && hydrated?.get(item.id);
    return full ? { ...item, turnChanges: full } : item;
  });
  const markers = turn.filter(item => item.turnChanges);
  const details = turnChanges(turn) ?? undefined;
  const files = details?.filesChanged ?? [];
  const revision = createHash('sha256')
    .update(markers.map(marker => marker.id).join(' '))
    .update(details?.evidence ? 'evidence-v1' : JSON.stringify(details ?? null))
    .digest('hex');
  const summaryMarkerIds = markers.filter(marker => marker.turnChanges?.summaryOnly).map(marker => marker.id);
  return { turnId, revision, files, details, summaryMarkerIds, evidenceFiles: new Map(),
    ...(details ? sharedChanges(details) : {}) };
}

export function turnChangesPage(
  items: AgentTranscriptItem[],
  turnId: string,
  offset: number,
  path?: string,
  lineOffset = 0,
  expectedRevision?: string,
  source: SessionChatChangeSource = 'net',
) {
  return preparedChangesPage(
    prepareTurnChanges(items, turnId),
    offset,
    path,
    lineOffset,
    expectedRevision,
    source,
  );
}

export function preparedChangesPage(
  prepared: PreparedTurnChanges,
  offset: number,
  path?: string,
  lineOffset = 0,
  expectedRevision?: string,
  source: SessionChatChangeSource = 'net',
  query?: string,
) {
  const { turnId, details } = prepared;
  const revision = source === 'net' ? prepared.revision
    : createHash('sha256').update(prepared.revision).update(source).digest('hex');
  let files = prepared.files;
  if (source !== 'net') {
    const cached = prepared.evidenceFiles.get(source);
    if (cached) files = cached;
    else {
      const grouped = reviewEvidence(details?.evidence?.tools ?? [], source);
      prepared.evidenceFiles.set(source, grouped);
      files = grouped;
    }
  }
  const shared = source === 'net' ? prepared.shared : files.some(file => file.attribution === 'shared');
  const metadata = details ? evidenceMetadata(details) : {};
  const search = query?.trim().toLowerCase();
  if (search) files = files.filter(file => file.path.toLowerCase().includes(search));
  const notice = [
    source === 'command' ? 'These edits were observed while tools ran and may include other writers.'
      : source === 'net' && details?.evidence && files.some(file => file.attribution === 'observed' || file.attribution === 'shared')
        ? 'Net worktree changes can include manual edits or changes from other sessions.'
        : undefined,
    metadata.notice,
  ].filter(Boolean).join(' ');
  if (expectedRevision && revision !== expectedRevision)
    throw new BadRequestException(
      'These changes were updated. Reopen the review.',
    );
  const selected =
    path === undefined ? undefined : files.find((file) => file.path === path);
  if (path !== undefined && !selected)
    throw new BadRequestException('This file is no longer part of the reply.');
  const pageOffset = selected
    ? Math.floor(files.indexOf(selected) / 100) * 100
    : offset;
  if (pageOffset > files.length)
    throw new BadRequestException('Invalid changes page.');
  const lines: ChangeLine[] = [];
  let more = false;
  if (selected) {
    let cursor = 0,
      bytes = 0;
    for (const line of fileLines(selected)) {
      if (cursor++ < lineOffset) continue;
      const size = Buffer.byteLength(JSON.stringify(line));
      if (lines.length >= 400 || bytes + size > 128 * 1024) {
        more = true;
        break;
      }
      bytes += size;
      lines.push(line);
    }
  }
  return {
    turnId,
    revision,
    offset: pageOffset,
    files: files.slice(pageOffset, pageOffset + 100).map(changedFile),
    total: files.length,
    ...(files.length > 100 && !selected ? { lineTotals: files.reduce((totals, file) => {
      totals.add += file.additions;
      totals.del += file.deletions;
      return totals;
    }, { add: 0, del: 0 }) } : {}),
    ...(shared ? { shared: true as const } : {}),
    ...(source !== 'net' ? { source } : {}),
    ...(metadata.sources ? { sources: metadata.sources } : {}),
    ...(notice ? { notice } : {}),
    nextOffset: pageOffset + 100 < files.length ? pageOffset + 100 : null,
    content: selected
      ? {
          path: selected.path,
          lines,
          nextOffset: more ? lineOffset + lines.length : null,
          ...(!lines.length && !more
            ? {
                error:
                  selected.diffUnavailable ??
                  'This transcript does not include a text diff for this file.',
              }
            : {}),
        }
      : null,
  };
}
