/**
 * BackgroundTasksRegistry — the latest background-task snapshot per process.
 *
 * `onBackgroundTasksChanged` fires only on change (register/settle), and the
 * resulting `background-tasks` process event is a bare EventEmitter fan-out to
 * whoever is listening at that instant. A client that opens the chat later —
 * or reloads the page — therefore never learns that the turn is parked waiting
 * on a long-running background shell.
 *
 * This registry keeps the last snapshot in memory so `handleProcessStream` can
 * replay it on connect, the same way it already replays conversation turns and
 * pending ask-user questions.
 *
 * In-memory on purpose: a turn cannot outlive the server process, so a
 * persisted snapshot could only ever be wrong after a restart — the process
 * record would still say `running` with nothing actually draining. Commands
 * that outlive the turn itself are tracked by {@link BackgroundCommandsTracker}.
 */

import type { BackgroundTasksInfo } from '../../agents';
import { internalChannel, type InternalChannelClient } from '@plusplusoneplusplus/coc-native';

export class BackgroundTasksRegistry {
    /** processId → latest snapshot with at least one active task. */
    private readonly snapshots = new Map<string, BackgroundTasksInfo>();

    /**
     * Store the latest snapshot for a process. A snapshot with nothing active
     * deletes the entry instead of being stored, so "no entry" and "nothing
     * active" are the same state and the map self-drains as turns settle.
     */
    record(processId: string, info: BackgroundTasksInfo): void {
        if (!info || info.backgroundTotalActive <= 0) {
            this.snapshots.delete(processId);
            return;
        }
        this.snapshots.set(processId, info);
    }

    /** Latest snapshot for a process, or undefined when nothing is active. */
    get(processId: string): BackgroundTasksInfo | undefined {
        return this.snapshots.get(processId);
    }

    /** Drop a process's entry. Idempotent leak guard for turn teardown. */
    clear(processId: string): void {
        this.snapshots.delete(processId);
    }

    /** Drop every entry. Test/shutdown helper. */
    dispose(): void {
        this.snapshots.clear();
    }
}

/** Process-wide singleton shared by the executors and the SSE stream handler. */
export const backgroundTasksRegistry = new BackgroundTasksRegistry();

/** True when the chat's running turn has finished its reply and only background tasks remain. */
export function isAgentIdleOnBackgroundTasks(processId: string, registry: BackgroundTasksRegistry = backgroundTasksRegistry): boolean {
    const snapshot = registry.get(processId);
    return snapshot?.agentIdle === true && snapshot.backgroundTotalActive > 0;
}

/** A shell command a chat's agent left running after its turn ended. */
export interface BackgroundCommand {
    id: string;
    description?: string;
    pid: number;
}

/** Whether a process with this PID exists. EPERM means it exists but is not ours to signal. */
export function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'EPERM';
    }
}

/** How long coc-server may take to stop a chat's commands. */
const STOP_TIMEOUT_MS = 120_000;

export interface BackgroundCommandsTrackerOptions {
    /** Liveness check; injected by tests. */
    isAlive?: (pid: number) => boolean;
    front?: () => Pick<InternalChannelClient, 'call'>;
}

/**
 * BackgroundCommandsTracker — shell commands that outlive their chat's turn.
 *
 * A turn can end (its reply done, a question posted) while a command the
 * agent started in the background keeps running: an install, a dev server.
 * The process record then says the chat is idle or waiting on the user, and an
 * idle check that restarts the server kills the command. The provider reports
 * such commands at turn end with their PID (`BackgroundTasksInfo.afterTurn`).
 * coc-server follows and stops them, with the chats' status lines
 * (`rust/server/src/running_work.rs`); this repeats what it says ({@link show}),
 * so the chat, the server and the queue's running count can all say work is
 * still running.
 */
export class BackgroundCommandsTracker {
    private readonly byChat = new Map<string, BackgroundCommand[]>();
    private readonly isAlive: (pid: number) => boolean;
    private readonly front: () => Pick<InternalChannelClient, 'call'>;

    constructor(options: BackgroundCommandsTrackerOptions = {}) {
        this.isAlive = options.isAlive ?? isPidAlive;
        this.front = options.front ?? internalChannel;
    }

    /** What coc-server says a chat has running now. */
    show(processId: string, commands: readonly BackgroundCommand[]): void {
        if (commands.length > 0) this.byChat.set(processId, [...commands]);
        else this.byChat.delete(processId);
    }

    /** What a turn left running; coc-server follows it from here. */
    set(processId: string, commands: readonly BackgroundCommand[]): void {
        const known = commands.filter(command => Number.isInteger(command.pid) && command.pid > 0);
        // Shown at once: the turn's end names them in the chat's status line.
        this.show(processId, known.filter(command => this.isAlive(command.pid)));
        this.front().call('running_work', 'set', { processId, commands: known }).catch((error: unknown) => {
            process.stderr.write(`[BackgroundCommands] coc-server does not follow what chat ${processId} left running: ${error instanceof Error ? error.message : String(error)}\n`);
            this.show(processId, []);
        });
    }

    /** A chat's running commands, oldest first; empty when none. */
    get(processId: string): readonly BackgroundCommand[] {
        return this.byChat.get(processId) ?? [];
    }

    /** Chats with at least one running command. */
    processIds(): string[] {
        return [...this.byChat.keys()];
    }

    /** Running commands across all chats. */
    total(): number {
        let total = 0;
        for (const commands of this.byChat.values()) total += commands.length;
        return total;
    }

    /** Has coc-server stop them; false when none ran. */
    async stop(processId: string): Promise<boolean> {
        if (this.get(processId).length === 0) return false;
        const { stopped, error } = await this.front().call<{ stopped: boolean; error: string | null }>('running_work', 'stop', { processId }, STOP_TIMEOUT_MS);
        if (error) throw new Error(error);
        return stopped;
    }

    /** Forget everything. Test helper. */
    dispose(): void {
        this.byChat.clear();
    }
}

/** Process-wide singleton shared by the executors, the RPC services and the queue stats. */
export const backgroundCommandsTracker = new BackgroundCommandsTracker();
