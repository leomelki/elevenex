import type { Status } from '../../ui';
import type { ConversationAttachment, ConversationMention } from '../conversation.models';
import { parseMarkdown, type MarkdownBlock, type MarkdownInline } from '../markdown/markdown-parser';
import { agentIdentity, type AgentWorkTarget } from './agent-work.models';

/** What became of an agent's turn. Only the plan of a goal knows of checks and blockers. */
export type AgentReturnOutcome = 'returned' | 'passed' | 'checks-failed' | 'checks-open' | 'failed' | 'stopped' |
  'blocked' | 'decision' | 'message' | 'unknown';
export type ReturnTone = 'danger' | 'attention';

/** One agent that came back to this conversation. */
export interface AgentReturn {
  /** Stable. The first return of a message has the ID of that message. */
  readonly id: string;
  readonly message: string;
  readonly name: string;
  /** Only where there are several to tell apart. */
  readonly repo?: string;
  readonly harness?: string;
  readonly outcome: AgentReturnOutcome;
  readonly text: string;
  /** Only the start of its report was delivered. */
  readonly truncated: boolean;
  readonly time?: string;
  readonly target: AgentWorkTarget;
  /** It works on a task of a goal. */
  readonly task: boolean;
  readonly mentions?: readonly ConversationMention[];
  readonly attachments?: readonly ConversationAttachment[];
}

/** An agent of a goal, as the plan has it. */
export interface AgentMember {
  readonly task: number;
  readonly name: string;
  readonly repo?: string;
  readonly harness?: string;
  /** What it reported to the plan, and when. The plan forgets old ones. */
  readonly reports: readonly { readonly at: number; readonly outcome: AgentReturnOutcome }[];
  /** What the plan says of its last turn, when that is settled. */
  readonly latest?: AgentReturnOutcome;
}
/** Given for the chat of a lead. Its agents go by their tasks, whatever their conversations are called. */
export interface ChatGoal {
  /** By session. */
  readonly members: Readonly<Record<string, AgentMember>>;
}

const WORDS: Readonly<Record<AgentReturnOutcome, { readonly words: string; readonly status?: Status; readonly tone?: ReturnTone }>> = {
  returned: { words: 'returned' },
  passed: { words: 'checks passed', status: 'done' },
  'checks-failed': { words: 'checks failed', status: 'failed', tone: 'danger' },
  'checks-open': { words: 'checks incomplete', status: 'attention', tone: 'attention' },
  failed: { words: 'failed', status: 'failed', tone: 'danger' },
  stopped: { words: 'stopped' },
  blocked: { words: 'blocked', status: 'attention', tone: 'attention' },
  decision: { words: 'needs you', status: 'attention', tone: 'attention' },
  message: { words: 'sent a message' },
  unknown: { words: 'reported' },
};

/** What must be seen without opening anything. Named when it is the only one. */
export interface ReturnProblem {
  readonly tone: ReturnTone;
  readonly count: number;
  readonly words: string;
  readonly name?: string;
}
export function returnProblems(returns: readonly Pick<AgentReturn, 'name' | 'outcome'>[]): readonly ReturnProblem[] {
  const found = returns.filter(row => WORDS[row.outcome].tone);
  if (found.length === 1) {
    const { tone, words } = WORDS[found[0]!.outcome];
    return [{ tone: tone!, count: 1, words, name: found[0]!.name }];
  }
  return (['danger', 'attention'] as const).flatMap((tone): readonly ReturnProblem[] => {
    const rows = found.filter(row => WORDS[row.outcome].tone === tone), only = new Set(rows.map(row => row.outcome));
    if (!rows.length) return [];
    return [{ tone, count: rows.length, words: tone === 'danger' ? 'failed' : only.size > 1 || only.has('checks-open') ? 'not finished' :
      only.has('blocked') ? 'blocked' : rows.length === 1 ? 'needs you' : 'need you' }];
  });
}

/** Everything one line says about the agents behind it. */
export interface ReturnLine {
  /** Harness IDs, empty for an unknown one. */
  readonly marks: readonly string[];
  readonly title: string;
  /** The title counts agents and is not the name of one. */
  readonly count?: boolean;
  readonly repo?: string;
  readonly words: string;
  readonly status?: Status;
  readonly tone?: ReturnTone;
  readonly problems: readonly ReturnProblem[];
  /** A message has something to say. A report is for whoever opens it. */
  readonly preview: string;
  readonly time?: string;
  /** The line for a screen reader. */
  readonly label: string;
}

function who(row: AgentReturn): string {
  return row.target.kind === 'session' ? 'session:' + row.target.session.sessionId : 'native:' + row.target.agentId;
}
export function problemText(problem: ReturnProblem): string {
  return (problem.name ?? problem.count) + ' ' + problem.words;
}

export function returnLine(returns: readonly AgentReturn[]): ReturnLine {
  const first = returns[0]!, agents = new Set(returns.map(who)).size;
  const marks = [...new Set(returns.map(row => row.harness ?? ''))].slice(0, 3);
  if (returns.length === 1) {
    const { words, status, tone } = WORDS[first.outcome] ?? WORDS.unknown;
    const harness = first.harness ? agentIdentity({ provider: first.harness }, true) : '';
    return { marks, title: first.name, repo: first.repo, words, status, tone, problems: [], time: first.time,
      preview: first.outcome === 'message' ? plainText(first.text) : '',
      label: [first.name, first.repo, harness].filter(Boolean).join(', ') + ': ' + words };
  }
  const all = (outcome: AgentReturnOutcome) => returns.every(row => row.outcome === outcome);
  const some = (...outcomes: AgentReturnOutcome[]) => returns.some(row => outcomes.includes(row.outcome));
  const title = agents === 1 ? first.name : agents + ' agents';
  const words = all('message') ? agents === 1 ? 'sent ' + returns.length + ' messages' : 'sent messages'
    : (some('message', 'decision', 'unknown') ? 'reported' : 'returned') + (agents === 1 ? ' ' + returns.length + ' times' : '');
  const problems = returnProblems(returns);
  return { marks, title, count: agents > 1, repo: agents === 1 ? first.repo : undefined, words, problems, preview: '',
    label: [title + ' ' + words, ...problems.map(problemText)].join(', ') };
}

const PREVIEW = 200;
function plainText(source: string): string {
  const text = blocksText(parseMarkdown(source.slice(0, PREVIEW)));
  return text && source.length > PREVIEW ? text + '…' : text;
}
function inlineText(nodes: readonly MarkdownInline[]): string {
  return nodes.map(node => 'children' in node ? inlineText(node.children) : node.text).join('');
}
function blocksText(blocks: readonly MarkdownBlock[]): string {
  return blocks.map(block => {
    switch (block.kind) {
      case 'paragraph':
      case 'heading': return inlineText(block.content);
      case 'quote': return blocksText(block.blocks);
      case 'list': return block.items.map(item => blocksText(item.blocks)).join(' ');
      case 'table': return block.headers.map(inlineText).join(' ');
      case 'embed': return block.caption;
      case 'embeds': return block.items.map(item => item.caption).join(' ');
      case 'code':
      case 'rule': return '';
    }
  }).join(' ').replace(/\s+/g, ' ').trim();
}
