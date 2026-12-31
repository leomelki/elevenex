import { markdownArtefactSections, taskArtefactMarkdownLink, type BackendResult, type SessionChatItem, type TaskArtefact, type TaskArtefactAddress, type TaskArtefactPage, type TaskArtefactView } from '@elevenex/shared';
import { previewChatState, type SessionChatFixture } from './session-chat-fixture';

const stamp = '2026-11-29T12:30:00.000Z';
const base = { taskId: 11, sessionId: 101, publishedAt: stamp };
const chart = {
  type: 'line', unit: 'ms', labels: ['1', '4', '8', '16', '32', '64', '128'],
  series: [
    { label: 'Before', values: [42, 44, 49, 65, 98, 151, 222] },
    { label: 'After', values: [40, 41, 42, 48, 52, 67, 80] },
  ],
} as const;
const chartRow: TaskArtefact = {
  ...base, id: 'retry-latency', title: 'Retry latency by concurrency', folder: ['Release evidence', 'Performance'],
  revision: 2, versionLabel: 'Full concurrency run', entry: true, format: 'chart', bytes: JSON.stringify(chart).length,
  parts: chart.series.map((series, index) => ({ id: `series-${index}`, label: series.label })),
};
const notes = `# Retry handling

The first request claims the retry key before calling the provider. Later requests use the saved result from the original attempt.

## Behaviour

| Situation | Result |
| --- | --- |
| Same key | Reuse the original response |
| Different payload | Return a conflict |
| Provider timeout | Keep the claim while checking the outcome |

## Verification

Twelve local regressions cover concurrent requests, delayed receipts and expiry.

\`\`\`sh
pnpm test retry --runInBand
\`\`\``;
const notesRow: TaskArtefact = {
  ...base, id: 'retry-notes', title: 'Release notes', folder: ['Release evidence', 'Notes'],
  revision: 1, entry: true, format: 'markdown', bytes: new TextEncoder().encode(notes).length,
  parts: markdownArtefactSections(notes).flatMap(section => section.part ? [section.part] : []),
};
const text = 'Retry validation\n\n12 tests passed\n0 failed\n\nConcurrent duplicate requests share the original claim.';
const testRow: TaskArtefact = {
  ...base, id: 'retry-tests', title: 'Regression run', folder: ['Release evidence', 'Performance'],
  revision: 1, entry: false, format: 'text', bytes: text.length, parts: [],
};
const latest: readonly TaskArtefactView[] = [
  { artefact: chartRow, payload: { kind: 'chart', chart } },
  { artefact: notesRow, payload: { kind: 'markdown', text: notes } },
  { artefact: testRow, payload: { kind: 'text', text } },
];
const firstChart: TaskArtefactView = {
  artefact: { ...chartRow, revision: 1, versionLabel: 'Initial benchmark' },
  payload: { kind: 'chart', chart: { ...chart, series: [{ ...chart.series[0], values: [44, 45, 51, 67, 101, 154, 226] }, chart.series[1]] } },
};

export class ArtefactsFixture {
  extra: readonly TaskArtefactView[] = [];
  revision = 0;
  mode: 'ready' | 'loading' | 'error' = 'ready';
  private release?: () => void;

  seed(chat: SessionChatFixture): void {
    const item = (id: string, kind: SessionChatItem['kind'], text: string): SessionChatItem => ({
      id, kind, text, timestamp: stamp, toolId: null, toolName: null, toolKind: null, input: '', error: false, truncated: false,
    });
    chat.seed(101, {
      items: [
        item('artefact-prompt', 'user', 'Can we ship the retry fix? Show me the benchmark and the changed behaviour.'),
        item('artefact-answer', 'assistant', [
          'The retry fix passes all 12 concurrency regressions. At 128 concurrent requests, p95 latency fell from **222 ms to 80 ms**.',
          taskArtefactMarkdownLink({ ...chartRow, part: 'point-1-6' }, chartRow.title),
          `See ${taskArtefactMarkdownLink(notesRow, notesRow.title)} for the behaviour and verification details.`,
        ].join('\n\n')),
      ],
      state: previewChatState(),
    });
  }
  list(taskId: number): BackendResult<TaskArtefactPage> {
    return { ok: true, value: { taskId, items: taskId === base.taskId ? latest.map(item => item.artefact) : this.extra.filter(v => v.artefact.taskId === taskId).map(v => v.artefact), next: null } };
  }
  versions(taskId: number, id: string): BackendResult<TaskArtefactPage> {
    const items = [...latest, firstChart, ...this.extra].map(view => view.artefact).filter(row => row.taskId === taskId && row.id === id);
    return { ok: true, value: { taskId, items, next: null } };
  }
  async open(address: TaskArtefactAddress): Promise<BackendResult<TaskArtefactView>> {
    if (this.mode === 'loading') await new Promise<void>(resolve => { this.release = resolve; });
    const item = [...latest, firstChart, ...this.extra].find(item => item.artefact.taskId === address.taskId && item.artefact.id === address.id &&
      (address.revision === undefined || item.artefact.revision === address.revision));
    return item && this.mode !== 'error' ? { ok: true, value: item } :
      { ok: false, error: { code: 'transport', message: 'The artefact is temporarily unavailable.' } };
  }
  setMode(mode: ArtefactsFixture['mode']): void {
    this.mode = mode;
    const release = this.release;
    this.release = undefined;
    release?.();
  }
}
