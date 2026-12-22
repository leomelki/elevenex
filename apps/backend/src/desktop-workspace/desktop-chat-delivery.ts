import { createHash, randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { isSessionChatDeliveryId } from '@elevenex/shared';
import type { AgentPromptDisposition } from '../agent-runtime/agent-runtime.types.js';
import type { SessionPromptReceipts } from '../sessions/session-prompt-receipts.js';

const logger = new Logger('DesktopChatDelivery');

/** Fixed codes let the desktop explain a refusal without exposing server text. */
function notSent(code: 'chat_message_rejected' | 'chat_agent_stopped' | 'chat_agent_failed', message: string) {
  return new ConflictException({ code, message });
}

function hash(value: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function desktopChatDeliveryKey(sessionId: number, deliveryId: unknown): string {
  if (!isSessionChatDeliveryId(deliveryId)) throw new BadRequestException('Invalid conversation delivery ID.');
  // Keep desktop sends separate from inter-session and MCP requests.
  return hash(['desktop-chat', sessionId, deliveryId]);
}

export async function trackDesktopChatDelivery(
  receipts: SessionPromptReceipts | undefined,
  sessionId: number,
  deliveryId: unknown,
  inputs: readonly unknown[],
  send: (dispatch?: () => void, onAccepted?: (disposition: AgentPromptDisposition) => void, onRejected?: () => void) => Promise<void>,
  settled?: (deliveryId: string) => void,
): Promise<void> {
  if (deliveryId === undefined) return send();

  if (!isSessionChatDeliveryId(deliveryId)) throw new BadRequestException('Invalid conversation delivery ID.');
  const key = desktopChatDeliveryKey(sessionId, deliveryId);
  if (!receipts) throw new ServiceUnavailableException('Message receipts are unavailable.');
  const { created, receipt } = receipts.reserve({
    id: randomUUID(), key, fingerprint: hash(inputs), sessionId, senderId: null, delivery: 'preparing',
  });
  if (!created) {
    if (receipt.delivery === 'accepted') return;
    if (receipt.delivery === 'failed') throw notSent('chat_message_rejected', 'The message was rejected.');
    throw new ServiceUnavailableException('Message delivery is still unconfirmed.');
  }

  const record = (state: 'accepted' | 'failed', disposition?: AgentPromptDisposition) => {
    if (receipts.record(receipt.id, state, disposition)) settled?.(deliveryId);
  };
  const unconfirmed = () => {
    if (receipts.markUnconfirmed(receipt.id)) settled?.(deliveryId);
    return new ServiceUnavailableException('Message delivery is still unconfirmed.');
  };
  let dispatched = false;
  let accepted = false;
  let rejected = false;
  // A steer the harness declined can continue as a queued message. Both
  // handoffs belong to this one claim.
  const dispatch = () => {
    if (dispatched) return;
    receipts.beginDispatch(receipt.id);
    dispatched = true;
  };
  try {
    await send(dispatch, disposition => {
      if (accepted) return;
      accepted = true;
      try {
        // Acceptance is stronger evidence than the fence. Never report an
        // accepted message as unsent because its handoff skipped the claim.
        dispatch();
        record('accepted', disposition);
      } catch {
        // Keep a receipt-write failure out of the harness callback. Try again
        // after submitPrompt returns, without dispatching a second message.
        logger.error(`Could not save prompt acceptance for session ${sessionId}.`);
      }
    }, () => { rejected = true; });
  } catch (error) {
    if (!accepted) {
      if (!dispatched) {
        record('failed');
        if (error instanceof HttpException) throw error;
        // A harness that never started is a definite answer, not a lost reply.
        logger.warn(`Message was not sent for session ${sessionId}: ${String(error)}`);
        throw notSent('chat_agent_failed', 'The agent could not start, so the message was not sent.');
      }
      if (!rejected) {
        // An error after the boundary (including a provider-side 4xx) is not
        // itself proof that the native request could not have taken effect.
        throw unconfirmed();
      }
    }
  }
  if (!accepted) {
    if (rejected) {
      record('failed');
      throw notSent('chat_message_rejected', 'The message was rejected.');
    }
    if (dispatched) throw unconfirmed();
    record('failed');
    throw notSent('chat_agent_stopped', 'The agent stopped before the message was sent.');
  }
  record('accepted');
}
