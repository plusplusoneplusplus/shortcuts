/**
 * Shells a Copilot turn leaves running when it ends.
 *
 * A Copilot agent can start a shell that keeps running after its reply (an
 * async/detached `bash` call: an install, a dev server). The turn then ends
 * and `session.background_tasks_changed` carries no payload, so nothing tells
 * CoC the command is still alive. The session's `tasks.list` RPC does: it
 * lists every shell task with its status and, when known, its PID.
 *
 * {@link listRunningCopilotShells} reads that list once at turn end so the
 * host can keep reporting the chat as running a command until the PID exits.
 * The RPC is experimental: a CLI without it, a slow answer or an error yields
 * an empty list, never a failed turn.
 */

import type { BackgroundTasksInfo } from './streaming-session';

/** The slice of a Copilot session this needs. */
export interface CopilotTasksSession {
    rpc?: { tasks?: { list?: () => Promise<{ tasks?: unknown[] }> } };
}

type ShellEntry = BackgroundTasksInfo['backgroundShells'][number];

const DEFAULT_TIMEOUT_MS = 2000;

/** Running shell tasks with a PID, or [] when the session cannot say. */
export async function listRunningCopilotShells(session: CopilotTasksSession, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ShellEntry[]> {
    const list = session.rpc?.tasks?.list;
    if (typeof list !== 'function') return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const result = await Promise.race([
            list.call(session.rpc!.tasks),
            new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), timeoutMs); }),
        ]);
        const shells: ShellEntry[] = [];
        for (const task of result?.tasks ?? []) {
            const t = task as { type?: unknown; status?: unknown; id?: unknown; pid?: unknown; description?: unknown; command?: unknown };
            if (t.type !== 'shell' || t.status !== 'running' || typeof t.id !== 'string') continue;
            if (typeof t.pid !== 'number' || !Number.isInteger(t.pid) || t.pid <= 0) continue;
            const description = (typeof t.description === 'string' && t.description.trim())
                || (typeof t.command === 'string' && t.command.trim()) || undefined;
            shells.push({ id: t.id, type: 'shell', pid: t.pid, ...(description ? { description } : {}) });
        }
        return shells;
    } catch {
        return [];
    } finally {
        if (timer) clearTimeout(timer);
    }
}
