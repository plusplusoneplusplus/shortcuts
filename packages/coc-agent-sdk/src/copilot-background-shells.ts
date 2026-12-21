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

import { captureProcessTree, terminateProcessTree, type ProcessTreeSnapshot } from '@plusplusoneplusplus/coc-native';
import type { BackgroundTasksInfo } from './streaming-session';
import { getAIServiceLogger } from './logger';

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

/** How long Stop leaves the CLI to end its own shells before CoC ends what is left. */
export const COPILOT_SHELL_EXIT_GRACE_MS = 1000;

/**
 * Snapshot the process trees of the shells a session is running, taken at
 * Stop before the abort reaches the CLI. Copilot runs shell commands inside
 * its shared runtime and `abort` does not end them, so a stopped turn's
 * `sleep`, build or dev server kept running. Only this session's shells are
 * captured (its `tasks.list`), never the runtime or other chats' commands.
 * Never throws.
 */
export async function captureCopilotShellTrees(session: CopilotTasksSession, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ProcessTreeSnapshot[]> {
    const shells = await listRunningCopilotShells(session, timeoutMs);
    const pids = shells.flatMap(shell => (shell.pid ? [shell.pid] : []));
    const snapshots = await Promise.all(pids.map(pid => captureProcessTree(pid).catch(() => undefined)));
    return snapshots.filter((snapshot): snapshot is ProcessTreeSnapshot => !!snapshot && snapshot.members.length > 0);
}

/**
 * End what is left of captured shell trees after the CLI's grace window:
 * SIGTERM, then SIGKILL (Windows: `taskkill /T /F`). Never throws.
 */
export async function endCopilotShellTrees(
    snapshots: readonly ProcessTreeSnapshot[],
    graceMs = COPILOT_SHELL_EXIT_GRACE_MS,
): Promise<void> {
    if (snapshots.length === 0) return;
    await new Promise(resolve => setTimeout(resolve, graceMs));
    const log = getAIServiceLogger();
    for (const snapshot of snapshots) {
        try {
            const result = await terminateProcessTree(snapshot);
            if (result.signalled.length > 0 || result.survivors.length > 0) {
                log.info(
                    { event: 'copilot_shell_tree_ended', signalled: result.signalled.length, survivors: result.survivors.length },
                    'Ended a shell command of a stopped Copilot turn',
                );
            }
        } catch (err) {
            log.warn(
                { event: 'copilot_shell_tree_end_failed', error: err instanceof Error ? err.message : String(err) },
                'Could not end a shell command of a stopped Copilot turn',
            );
        }
    }
}

/**
 * Stop for a Copilot session: capture its running shells, run `abort`, then
 * end whatever of those shells the CLI left running. Resolves with `abort`'s
 * result; the shell cleanup finishes in the background.
 */
export async function abortWithShells<T>(session: CopilotTasksSession, abort: () => Promise<T>): Promise<T> {
    const trees = await captureCopilotShellTrees(session, 1000).catch(() => []);
    try {
        return await abort();
    } finally {
        void endCopilotShellTrees(trees);
    }
}
