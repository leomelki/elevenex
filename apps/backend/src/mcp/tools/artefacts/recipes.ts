import type { ArtefactPublication } from '../../../task-artefacts/task-artefacts.service.js';

export const artefactIntents = [
  'decision',
  'benchmark',
  'walkthrough',
  'diagram',
  'interactive',
] as const;

/** Examples are ordinary publish arguments, equally usable by every coding harness. */
export const artefactRecipes = {
  decision: {
    guidance:
      'Surface the choice and the evidence that would change it. Markdown headings become shareable parts.',
    example: {
      id: 'rollout-choice',
      title: 'Rollout choice',
      format: 'markdown',
      content:
        '## Recommendation\nStart with one worker pool. It limits the impact while we measure queue delay.\n\n## Revisit when\nExpand to the other pools once the first pool meets its latency target.',
    },
  },
  benchmark: {
    guidance:
      'For a few comparable series, the native chart supplies keyboard inspection, point references and a data table. Name the unit and use measured values.',
    example: {
      id: 'queue-latency',
      title: 'Queue latency by worker count',
      format: 'chart',
      chart: {
        type: 'line',
        unit: 'ms',
        labels: ['1 worker', '8 workers', '16 workers'],
        series: [
          { label: 'Baseline p95', values: [12, 24, 49] },
          { label: 'Candidate p95', values: [12, 17, 21] },
        ],
      },
    },
  },
  walkthrough: {
    guidance:
      'Keep findings beside the evidence. Give sections stable IDs for Mention in chat. The optional document styles handle headings, quotes, code, figures and tables.',
    example: {
      id: 'cache-review',
      title: 'Cache review',
      format: 'html',
      parts: [{ id: 'invalidation', label: 'Invalidation' }],
      body: '<main><h1>One refresh per revision</h1><p>Readers can share a pending request while the revision stays current.</p><section id="invalidation"><h2>When the revision changes</h2><p>The old request may finish, but its result belongs to the old revision.</p><details><summary>Review the acceptance condition</summary><pre><code>reply.revision === current.revision</code></pre></details></section></main>',
    },
  },
  diagram: {
    guidance:
      'Inline SVG is portable. A viewBox lets the figure scale in the panel. Label the relationships and provide a text equivalent.',
    example: {
      id: 'snapshot-flow',
      title: 'From draft to snapshot',
      format: 'html',
      body: '<main><h1>From draft to snapshot</h1><figure><svg viewBox="0 0 320 80" role="img" aria-labelledby="flow"><title id="flow">Publish copies a draft into a saved revision</title><g fill="none" stroke="currentColor"><rect x="2" y="12" width="100" height="52" rx="8"/><path d="M108 38h92m-7-6 7 6-7 6"/><rect x="208" y="12" width="110" height="52" rx="8"/></g><g fill="currentColor" text-anchor="middle"><text x="52" y="43">Draft</text><text x="263" y="43">Snapshot</text></g></svg><figcaption>Publishing copies the draft. Later edits leave that saved revision available.</figcaption></figure></main>',
    },
  },
  interactive: {
    guidance:
      'A labelled native control and a small script often suffice. Try the default and an extreme value. Use custom HTML or a bundle when the interaction calls for it.',
    example: {
      id: 'batch-estimate',
      title: 'Batch duration estimate',
      format: 'html',
      body: `<main><h1>Batch duration</h1>
<p>Estimate the time for 120 one-minute jobs split evenly across workers.</p>
<label for="workers">Workers</label> <select id="workers"><option>1</option><option selected>4</option><option>8</option></select>
<p>Estimated duration <output class="result" id="duration" for="workers">30 minutes</output></p></main>
<script>
  const workers = document.querySelector('#workers');
  workers.addEventListener('change', () => {
    document.querySelector('#duration').textContent = Math.ceil(120 / Number(workers.value)) + ' minutes';
  });
</script>`,
    },
  },
} satisfies Record<
  (typeof artefactIntents)[number],
  {
    guidance: string;
    example: Pick<ArtefactPublication, 'id' | 'title' | 'format'> &
      Partial<ArtefactPublication>;
  }
>;
