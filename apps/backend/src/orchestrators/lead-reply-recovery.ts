import type {
  AgentRuntimeProvider,
  AgentTranscriptItem,
} from '../agent-runtime/agent-runtime.types.js';
import { latestConversationReply } from '../agent-runtime/conversation-export.service.js';
import { untilSessionDeadline } from '../mcp/tools/session-deadline.js';
import type { HostWork } from './lead-turn-recovery.js';

type Active = NonNullable<HostWork['active']>;
interface Receipt {
  prompt: AgentTranscriptItem;
  answer?: string;
}

/** Do not retain the transcript while waiting for the host to settle again.
 * A saved claim marker is needed only if the live prompt receipt was missed. */
function receipt(
  history: AgentTranscriptItem[],
  active: Active,
): Receipt | null {
  const index = history.findLastIndex((item) => item.kind === 'user');
  const prompt = history[index];
  if (!prompt || !active.promptId) return null;
  const token = active.promptId.startsWith('claim:')
    ? active.promptId.slice(6)
    : null;
  const marker = token ? '[Elevenex lead message ' + token + ']' : undefined;
  if (
    marker ? !prompt.content?.startsWith(marker) : prompt.id !== active.promptId
  )
    return null;
  const reply = latestConversationReply(history.slice(index));
  return {
    prompt: {
      kind: 'user',
      id: prompt.id,
      timestamp: prompt.timestamp,
      content: marker,
    },
    answer: reply?.content?.trim().slice(0, 64000) || undefined,
  };
}

interface Read {
  controller: AbortController;
  sessionId: number;
  messageId: number;
  promptId: string | null;
  result?: Receipt | null;
}

/** Share one read per claim. A timed-out provider can still return late,
 * but its result no longer has authority to publish. The pump rechecks
 * current host, lifecycle and durable receipt before using any result. */
export class LeadReplyRecovery {
  private readonly reads = new Map<number, Read>();
  private readonly exhausted = new Map<
    number,
    { sessionId: number; active: Active }
  >();

  constructor(private readonly wake: (leadId: number) => void) {}

  /** Worker events and new queued posts also wake the dispatcher. They do
   * not imply the old transcript changed. A new receipt remains eligible. */
  waitingForEvidence(leadId: number, sessionId: number, active: Active) {
    const saved = this.exhausted.get(leadId);
    return (
      saved?.sessionId === sessionId &&
      saved.active.id === active.id &&
      saved.active.promptId === active.promptId &&
      saved.active.delivery === active.delivery
    );
  }

  pause(leadId: number, sessionId: number, active: Active) {
    this.exhausted.set(leadId, { sessionId, active });
  }

  requestCheck(leadId: number) {
    // A provider that is still unwinding a cancelled read owns this slot.
    if (this.reads.get(leadId)?.controller.signal.aborted) return;
    this.exhausted.delete(leadId);
  }

  take(
    leadId: number,
    sessionId: number,
    active: Active,
    provider: AgentRuntimeProvider,
  ): Receipt | null | undefined {
    const previous = this.reads.get(leadId);
    if (
      previous &&
      previous.sessionId === sessionId &&
      previous.messageId === active.id &&
      previous.promptId === active.promptId
    ) {
      if (previous.result !== undefined) this.reads.delete(leadId);
      return previous.result;
    }
    this.forget(leadId);
    const read: Read = {
      controller: new AbortController(),
      sessionId,
      messageId: active.id,
      promptId: active.promptId,
    };
    this.reads.set(leadId, read);
    void this.load(leadId, read, active, provider);
    return undefined;
  }

  private async load(
    leadId: number,
    read: Read,
    active: Active,
    provider: AgentRuntimeProvider,
  ) {
    try {
      const { signal } = read.controller;
      const operation = provider.getHistory(read.sessionId, {
        changeDetails: 'summary',
        signal,
      });
      const history = await untilSessionDeadline(operation, 30_000, signal);
      if (this.reads.get(leadId) !== read) return;
      if (!history) {
        // Stop I/O when this was the last reader. Providers without abort
        // support must settle before even a manual check can start a new scan.
        this.pause(leadId, read.sessionId, active);
        read.controller.abort();
        const release = () => {
          if (this.reads.get(leadId) === read) this.reads.delete(leadId);
        };
        void operation.then(release, release);
        return;
      }
      read.result = receipt(history, active);
    } catch {
      read.result = null;
    }
    if (this.reads.get(leadId) === read) this.wake(leadId);
  }

  forget(leadId: number) {
    this.exhausted.delete(leadId);
    this.reads.get(leadId)?.controller.abort();
    this.reads.delete(leadId);
  }
  dispose() {
    this.exhausted.clear();
    for (const read of this.reads.values()) read.controller.abort();
    this.reads.clear();
  }
}
