/**
 * Who sent a chat message with `send_message`: the sending chat's id, title
 * and role, stored on the receiving user turn as `turnSource: { source: 'chat' }`
 * so the transcript can show "From orchestrator" / "From <thread>" instead of
 * a bubble that looks typed by the user. Display-only provenance.
 */

import type { AIProcess, ChatRelaySource, ProcessStore } from '@plusplusoneplusplus/forge';

const RELAY_TITLE_MAX = 120;

/** The chat's display title: user-set, then generated, then its prompt preview. */
export function relayChatTitle(process: Pick<AIProcess, 'customTitle' | 'title' | 'promptPreview'> | undefined): string | undefined {
    const raw = process?.customTitle?.trim() || process?.title?.trim() || process?.promptPreview?.trim();
    if (!raw) return undefined;
    const line = raw.split('\n')[0].trim();
    return line.length > RELAY_TITLE_MAX ? `${line.slice(0, RELAY_TITLE_MAX - 1)}…` : line;
}

export function isOrchestratorMetadata(process: Pick<AIProcess, 'metadata'> | undefined): boolean {
    return (process?.metadata as { orchestrator?: unknown } | undefined)?.orchestrator === true;
}

/**
 * The invoking chat as a turn's sender, shown in the receiving chat ("From
 * orchestrator", "From <thread>"). Display-only; undefined when the caller is
 * not a stored chat. Never throws.
 */
/** The time zone of a chat's user, which the threads it starts have too. */
export async function chatTimeZone(store: ProcessStore, chatId: string | undefined): Promise<string | undefined> {
    const chat = chatId ? await store.getProcess(chatId) : undefined;
    return typeof chat?.metadata?.timeZone === 'string' ? chat.metadata.timeZone : undefined;
}

export async function resolveRelaySender(store: ProcessStore, parentProcessId: string | undefined,
    workspaceId?: string): Promise<ChatRelaySource | undefined> {
    if (!parentProcessId) return undefined;
    try {
        const sender = await store.getProcess(parentProcessId, workspaceId);
        if (!sender) return undefined;
        const title = relayChatTitle(sender);
        const senderWorkspace = (sender.metadata as { workspaceId?: unknown } | undefined)?.workspaceId;
        return {
            source: 'chat',
            chatId: sender.id,
            ...(typeof senderWorkspace === 'string' && senderWorkspace ? { workspaceId: senderWorkspace } : {}),
            ...(title ? { title } : {}),
            role: isOrchestratorMetadata(sender) ? 'orchestrator' : 'thread',
        };
    } catch {
        return undefined;
    }
}
