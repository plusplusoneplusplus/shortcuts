import type {
  CreateNoteChatRequest,
  CreateNoteChatResponse,
  NoteChatBindingResponse,
  NoteChatBindingsResponse,
  SetProcessNoteRequest,
  SetProcessNoteResponse,
  UploadNoteImageResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function workspaceNotesPath(workspaceId: string, suffix = ''): string {
  return `/workspaces/${encodePathSegment(workspaceId)}/notes${suffix}`;
}

export class NotesClient {
  constructor(private readonly transport: RequestAdapter) {}

  uploadImage(workspaceId: string, fileName: string, data: string, root?: string): Promise<UploadNoteImageResponse> {
    return this.transport.request<UploadNoteImageResponse>(workspaceNotesPath(workspaceId, '/image'), {
      method: 'POST',
      body: { fileName, data, ...(root ? { root } : {}) },
    });
  }

  createChat(workspaceId: string, request: CreateNoteChatRequest): Promise<CreateNoteChatResponse> {
    // The declared scope rides inside `noteChat` alongside the path so the
    // server's enqueue binding step can honor it (a `per-workspace` submission
    // never binds the referenced note per-note). Scope only matters when a note
    // path is present, so it is omitted with the whole `noteChat` object otherwise.
    const noteChat = request.notePath
      ? {
          notePath: request.notePath,
          noteTitle: request.noteTitle,
          ...(request.scope ? { scope: request.scope } : {}),
        }
      : undefined;
    // Lay the generic composer context down first, then overlay the Notes-owned
    // reserved keys so an overlapping caller context can never override or drop the
    // note binding, Lens metadata, or extracted skills (AC-07 reserved-key merge).
    const context: Record<string, unknown> = {
      ...(request.context ?? {}),
      ...(request.autoProviderRouting ? { autoProviderRouting: { requested: true } } : {}),
      ...(noteChat ? { noteChat } : {}),
      ...(request.lensChat ? { lensChat: request.lensChat } : {}),
      ...(request.skills && request.skills.length > 0 ? { skills: [...request.skills] } : {}),
    };
    return this.transport.request<CreateNoteChatResponse>('/queue', {
      method: 'POST',
      body: {
        type: 'chat',
        priority: 'normal',
        payload: {
          kind: 'chat',
          mode: request.mode ?? 'ask',
          prompt: request.prompt,
          workspaceId,
          ...(request.workingDirectory ? { workingDirectory: request.workingDirectory } : {}),
          ...(request.model ? { model: request.model } : {}),
          ...(request.reasoningEffort ? { reasoningEffort: request.reasoningEffort } : {}),
          ...(request.chatStyle ? { chatStyle: request.chatStyle } : {}),
          ...(request.provider ? { provider: request.provider } : {}),
          ...(request.attachments && request.attachments.length > 0 ? { attachments: [...request.attachments] } : {}),
          context,
        },
        // Effort tier rides the top-level task config (like the shared composer),
        // so enqueue resolves it into the seeded model + reasoning effort.
        ...(request.effortTier ? { config: { effortTier: request.effortTier } } : {}),
      },
    });
  }

  /**
   * Retarget an existing Notes chat at a different note. Rewrites the process's
   * `notePath` / `noteTitle` metadata so the chat's *next* turn reads and diffs
   * the note it moved to, rather than the note it was created against.
   */
  setChatNote(processId: string, request: SetProcessNoteRequest): Promise<SetProcessNoteResponse> {
    return this.transport.request<SetProcessNoteResponse>(
      `/processes/${encodePathSegment(processId)}/note`,
      { method: 'POST', body: { ...request } },
    );
  }

  // ──────────────────────────────────────────────────────────────────────
  // Per-note chat bindings
  // ──────────────────────────────────────────────────────────────────────

  listChatBindings(workspaceId: string): Promise<NoteChatBindingsResponse> {
    return this.transport.request<NoteChatBindingsResponse>(
      workspaceNotesPath(workspaceId, '/chat-bindings'),
    );
  }

  getChatBindingByPath(workspaceId: string, notePath: string): Promise<NoteChatBindingResponse> {
    return this.transport.request<NoteChatBindingResponse>(
      workspaceNotesPath(workspaceId, '/chat-bindings/by-path'),
      { query: { path: notePath } },
    );
  }

  /**
   * Bind an existing chat task to a path. Used when widening a per-note chat to
   * section scope: there is no new enqueue to create the folder-keyed row, so
   * without this write the conversation would disappear on the next sibling click.
   */
  setChatBindingByPath(workspaceId: string, notePath: string, taskId: string): Promise<NoteChatBindingResponse> {
    return this.transport.request<NoteChatBindingResponse>(
      workspaceNotesPath(workspaceId, '/chat-bindings/by-path'),
      { method: 'PUT', query: { path: notePath }, body: { taskId } },
    );
  }

  deleteChatBindingByPath(workspaceId: string, notePath: string): Promise<void> {
    return this.transport.request<void>(
      workspaceNotesPath(workspaceId, '/chat-bindings/by-path'),
      { method: 'DELETE', query: { path: notePath } },
    );
  }

}
