import { Injectable, inject } from "@angular/core";
import type {
  BackendResult,
  SessionChatAgentRead,
  SessionChatAgentPage,
  ChatAttachmentUpload,
  ChatAttachmentReceipt,
  SessionChatCatalog,
  SessionChatCatalogRead,
  SessionChatSlashRead,
  SessionChatSlashReply,
  SessionChatCommand,
  SessionChatCommandReply,
  SessionChatDelivery,
  SessionChatDeliveryRead,
  SessionChatPage,
  SessionChatRead,
  SessionChatTurnWorkReply,
  SessionChatTurnWorkRead,
  SessionChatToolDetailsReply,
  SessionChatToolDetailsRead,
  SessionChatChangesRead,
  SessionChatChangesPage,
  SessionChatContentRead,
  SessionChatContent,
  SessionChatPromptEditRead,
  SessionChatPromptEdit,
  SessionChatMediaRead,
  SessionChatMedia,
  SessionChatStreamEvent,
  SessionChatWatch,
} from "@elevenex/shared";
import {
  BackendClientService,
  BACKEND_API,
} from "./backend-client.service";

@Injectable({ providedIn: "root" })
export class SessionChatClient {
  private readonly api = inject(BACKEND_API);
  private readonly backend = inject(BackendClientService);
  agent(scope: string, input: SessionChatAgentRead): Promise<BackendResult<SessionChatAgentPage>> {
    return this.invoke(scope, false, () => this.api.sessionChatAgent(scope, input));
  }
  upload(scope: string, input: ChatAttachmentUpload): Promise<BackendResult<ChatAttachmentReceipt>> {
    return this.invoke(scope, false, () => this.api.sessionChatUpload(scope, input));
  }
  changes(scope: string, input: SessionChatChangesRead): Promise<BackendResult<SessionChatChangesPage>> {
    return this.invoke(scope, false, () => this.api.sessionChatChanges(scope, input));
  }
  read(
    scope: string,
    input: SessionChatRead,
  ): Promise<BackendResult<SessionChatPage>> {
    return this.invoke(scope, false, () =>
      this.api.sessionChatRead(scope, input),
    );
  }
  watch(scope: string, input: SessionChatWatch, receive: (event: SessionChatStreamEvent) => boolean | Promise<boolean>) {
    return this.api.sessionChatStream(scope, input, receive);
  }
  turnWork(scope: string, input: SessionChatTurnWorkRead): Promise<BackendResult<SessionChatTurnWorkReply>> {
    return this.invoke(scope, false, () => this.api.sessionChatTurnWork(scope, input));
  }
  toolDetails(scope: string, input: SessionChatToolDetailsRead): Promise<BackendResult<SessionChatToolDetailsReply>> {
    return this.invoke(scope, false, () => this.api.sessionChatToolDetails(scope, input));
  }
  catalog(scope: string, input: SessionChatCatalogRead): Promise<BackendResult<SessionChatCatalog>> {
    return this.invoke(scope, false, () => this.api.sessionChatCatalog(scope, input));
  }
  slash(scope: string, input: SessionChatSlashRead): Promise<BackendResult<SessionChatSlashReply>> {
    return this.invoke(scope, false, () => this.api.sessionChatSlash(scope, input));
  }
  delivery(scope: string, input: SessionChatDeliveryRead): Promise<BackendResult<SessionChatDelivery>> {
    return this.invoke(scope, false, () => this.api.sessionChatDelivery(scope, input));
  }
  command(
    scope: string,
    input: SessionChatCommand,
  ): Promise<BackendResult<SessionChatCommandReply>> {
    return this.invoke(scope, true, () =>
      this.api.sessionChatCommand(scope, input),
    );
  }
  media(scope: string, input: SessionChatMediaRead): Promise<BackendResult<SessionChatMedia>> {
    return this.invoke(scope, false, () => this.api.sessionChatMedia(scope, input));
  }
  content(
    scope: string,
    input: SessionChatContentRead,
  ): Promise<BackendResult<SessionChatContent>> {
    return this.invoke(scope, false, () =>
      this.api.sessionChatContent(scope, input),
    );
  }
  promptEdit(scope: string, input: SessionChatPromptEditRead): Promise<BackendResult<SessionChatPromptEdit>> {
    return this.invoke(scope, false, () => this.api.sessionChatPromptEdit(scope, input));
  }
  cancel(scope: string, requestId: string): void {
    void this.api
      .sessionChatCancel?.(scope, requestId)
      .catch(() => undefined);
  }
  private async invoke<T>(
    scope: string,
    mutation: boolean,
    call: () => Promise<BackendResult<T>>,
  ): Promise<BackendResult<T>> {
    const stale = (): BackendResult<T> => ({
      ok: false,
      error: {
        code: "stale-scope",
        message: "The machine changed. Reopen this session.",
      },
    });
    if (this.backend.state().scope?.id !== scope) return stale();
    let result: BackendResult<T>;
    try {
      result = await call();
    } catch {
      result = {
        ok: false,
        error: {
          code: mutation ? "outcome-unknown" : "transport",
          message: mutation
            ? "The action may have completed. Check the conversation before trying again."
            : "Could not connect to this conversation.",
        },
      };
    }
    return this.backend.state().scope?.id === scope ? result : stale();
  }
}
