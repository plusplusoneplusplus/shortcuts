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

import type { BackgroundTasksInfo } from '@plusplusoneplusplus/coc-agent-sdk';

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

export interface BackgroundCommandsTrackerOptions {
    /** Liveness check; injected by tests. */
    isAlive?: (pid: number) => boolean;
}

/**
 * BackgroundCommandsTracker — shell commands that outlive their chat's turn.
 *
 * A turn can end (its reply done, a question posted) while a command the
 * agent started in the background keeps running: an install, a dev server.
 * The process record then says the chat is idle or waiting on the user, and an
 * idle check that restarts the server kills the command. The provider reports
 * such commands at turn end with their PID (`BackgroundTasksInfo.afterTurn`);
 * this tracker keeps them per chat until the PID exits, so the chat, the
 * server and the queue's running count can all say work is still running.
 * The server's `background-commands:sweep` job calls {@link sweep}.
 *
 * Only commands with a PID are tracked: without one nothing can tell when the
 * command ends. A PID the OS reuses for another program after the command
 * exits would keep an entry until that program exits too; that window is
 * accepted. In-memory: after a server restart nothing is tracked (the
 * restart normally ends these commands, and startup clears their status line).
 */
export class BackgroundCommandsTracker {
    private readonly byChat = new Map<string, BackgroundCommand[]>();
    private readonly listeners = new Set<(processId: string, commands: readonly BackgroundCommand[]) => void>();
    private readonly isAlive: (pid: number) => boolean;

    constructor(options: BackgroundCommandsTrackerOptions = {}) {
        this.isAlive = options.isAlive ?? isPidAlive;
    }

    /** Replace a chat's running commands; exited ones are dropped first. */
    set(processId: string, commands: readonly BackgroundCommand[]): void {
        const alive = commands.filter(command => Number.isInteger(command.pid) && command.pid > 0 && this.isAlive(command.pid));
        const before = this.byChat.get(processId);
        if (alive.length > 0) this.byChat.set(processId, alive.map(command => ({ ...command })));
        else this.byChat.delete(processId);
        if (before || alive.length > 0) this.notify(processId);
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

    /** Drop commands whose process exited, telling listeners about each chat that changed. */
    sweep(): void {
        for (const [processId, commands] of [...this.byChat]) {
            const alive = commands.filter(command => this.isAlive(command.pid));
            if (alive.length === commands.length) continue;
            if (alive.length > 0) this.byChat.set(processId, alive);
            else this.byChat.delete(processId);
            this.notify(processId);
        }
    }

    /** Called with a chat's commands after they change (an empty list: none left). */
    onChange(listener: (processId: string, commands: readonly BackgroundCommand[]) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    /** Forget everything. Test/shutdown helper. */
    dispose(): void {
        this.byChat.clear();
        this.listeners.clear();
    }

    private notify(processId: string): void {
        const commands = this.get(processId);
        for (const listener of this.listeners) {
            try { listener(processId, commands); } catch { /* non-fatal */ }
        }
    }
}

/** Process-wide singleton shared by the executors, the RPC services and the queue stats. */
export const backgroundCommandsTracker = new BackgroundCommandsTracker();
