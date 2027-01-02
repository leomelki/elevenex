import type { ChatExchange, ConversationAttachment, MessageSendOrigin } from '../conversation';

/** The first message while its workspace gets ready. The task keeps it until the agent has it. */
export interface FirstMessage {
  /** The same wherever it is shown, so that the real turn takes its place. */
  readonly key: string;
  readonly text: string;
  readonly attachments?: readonly ConversationAttachment[];
  /** What happens now, in a few words. */
  readonly activity: string;
  readonly error?: string;
  readonly action?: string;
  readonly sendOrigin?: MessageSendOrigin;
  readonly isNew?: boolean;
  readonly editable?: boolean;
  /** The engine still has it, or its files are on their way. Without it the conversation should show it in a moment. */
  readonly held?: boolean;
  readonly agent?: { readonly label: string; readonly harness: string; readonly mark: string };
}

export function firstExchange(message: FirstMessage): ChatExchange {
  const { key, text, attachments, activity, error, action, sendOrigin, isNew, editable, agent } = message;
  return {
    id: key, renderId: key, prompt: text, steps: [], answer: '', status: error ? 'failed' : 'live', streaming: false,
    ...(attachments?.length ? { attachments } : {}), ...(error ? { error, errorAction: action } : { activity }),
    ...(sendOrigin ? { sendOrigin } : {}), ...(isNew ? { isNew } : {}), ...(editable ? { promptEditable: true } : {}),
    ...(agent ? { author: agent.label, harness: agent.harness, mark: agent.mark } : {}),
  };
}

/** Lets the first turn of a conversation keep the bubble and the reply line of the message it began with. */
export class FirstMessageTurns {
  private readonly continued = new WeakMap<ChatExchange, ChatExchange>();

  project(exchanges: readonly ChatExchange[], message: FirstMessage | null, turn: string | undefined): readonly ChatExchange[] {
    if (!message) return exchanges;
    if (!exchanges.length) return [firstExchange(message)];
    const first = exchanges[0]!;
    if (first.id !== turn) return exchanges;
    let same = this.continued.get(first);
    if (!same || same.renderId !== message.key) {
      same = { ...first, renderId: message.key, isNew: false };
      this.continued.set(first, same);
    }
    return [same, ...exchanges.slice(1)];
  }
}
