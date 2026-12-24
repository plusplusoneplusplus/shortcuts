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
import { captureProcessTree, terminateProcessTree, type InternalChannelClient, type ProcessTreeSnapshot } from '@plusplusoneplusplus/coc-native';
import { execFile } from 'child_process';
import { promisify } from 'util';

/** A recycled PID can have the same executable name, so retain its birth time too. */
async function readProcessIdentity(pid: number): Promise<string | undefined> {
    try {
        const execFileAsync = promisify(execFile);
        const { stdout } = process.platform === 'win32'
            ? await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
                `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().Ticks }`,
            ], { timeout: 5000, windowsHide: true })
            : await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], { timeout: 5000 });
        return stdout.trim() || undefined;
    } catch (error) {
        if (isPidAlive(pid)) throw error;
        return undefined;
    }
}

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

/** How long Stop waits for killed processes to finish exiting. */
const STOP_EXIT_WAIT_MS = 2000;
const STOP_EXIT_POLL_MS = 25;
/** How long coc-server may take to stop a chat's commands. */
const STOP_TIMEOUT_MS = 120_000;

export interface BackgroundCommandsTrackerOptions {
    /** Liveness check; injected by tests. */
    isAlive?: (pid: number) => boolean;
    captureTree?: typeof captureProcessTree;
    terminateTree?: typeof terminateProcessTree;
    readIdentity?: typeof readProcessIdentity;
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
 * command ends. Stop checks the captured processes' birth times before
 * signalling their trees, never looking up a process by command text.
 * In-memory: after a server restart nothing is tracked (the
 * restart normally ends these commands, and startup clears their status line).
 *
 * With COC_STORE_OWNER_RUNNING_WORK=server they are coc-server's to follow and
 * stop, with the chats' status lines ({@link handOver}); this then only repeats
 * what it says ({@link show}).
 */
export class BackgroundCommandsTracker {
    private readonly byChat = new Map<string, BackgroundCommand[]>();
    private readonly listeners = new Set<(processId: string, commands: readonly BackgroundCommand[]) => void>();
    private readonly isAlive: (pid: number) => boolean;
    private readonly captureTree: typeof captureProcessTree;
    private readonly terminateTree: typeof terminateProcessTree;
    private readonly readIdentity: typeof readProcessIdentity;
    private front: InternalChannelClient | undefined;
    private readonly trees = new WeakMap<BackgroundCommand, Promise<{
        tree: ProcessTreeSnapshot;
        identities: Map<number, string | undefined>;
    }>>();

    constructor(options: BackgroundCommandsTrackerOptions = {}) {
        this.isAlive = options.isAlive ?? isPidAlive;
        this.captureTree = options.captureTree ?? captureProcessTree;
        this.terminateTree = options.terminateTree ?? terminateProcessTree;
        this.readIdentity = options.readIdentity ?? readProcessIdentity;
    }

    /** Leave the commands to coc-server from now on. */
    handOver(front: InternalChannelClient): void {
        this.front = front;
    }

    /** What coc-server says a chat has running now. */
    show(processId: string, commands: readonly BackgroundCommand[]): void {
        if (commands.length > 0) this.byChat.set(processId, [...commands]);
        else this.byChat.delete(processId);
        this.notify(processId);
    }

    /** Replace a chat's running commands; exited ones are dropped first. */
    set(processId: string, commands: readonly BackgroundCommand[]): void {
        if (this.front) {
            const known = commands.filter(command => Number.isInteger(command.pid) && command.pid > 0);
            // Shown at once: the turn's end names them in the chat's status line.
            this.show(processId, known.filter(command => this.isAlive(command.pid)));
            this.front.call('running_work', 'set', { processId, commands: known }).catch((error: unknown) => {
                process.stderr.write(`[BackgroundCommands] coc-server does not follow what chat ${processId} left running: ${error instanceof Error ? error.message : String(error)}\n`);
                this.show(processId, []);
            });
            return;
        }
        const alive = commands
            .filter(command => Number.isInteger(command.pid) && command.pid > 0 && this.isAlive(command.pid))
            .map(command => {
                const tracked = { ...command };
                const tree = Promise.resolve().then(() => this.captureTree(command.pid)).then(async tree => ({
                    tree,
                    identities: new Map(await Promise.all(tree.members.map(async member =>
                        [member.pid, await this.readIdentity(member.pid)] as const))),
                }));
                // Keep the rejection for Stop to report, without an unhandled rejection.
                void tree.then(snapshot => {
                    // A child that exited meanwhile has no identity, and nothing left to stop.
                    if (!snapshot.tree.members.length || [...snapshot.identities].some(([pid, identity]) => !identity && this.isAlive(pid))) {
                        this.markUnstoppable(processId, tracked);
                    }
                }, () => this.markUnstoppable(processId, tracked));
                this.trees.set(tracked, tree);
                return tracked;
            });
        const before = this.byChat.get(processId);
        if (alive.length > 0) this.byChat.set(processId, alive);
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

    /** Stop only trees captured for this chat when its commands were registered. */
    async stop(processId: string): Promise<boolean> {
        const commands = this.get(processId);
        if (commands.length === 0) return false;
        if (this.front) {
            const { stopped, error } = await this.front.call<{ stopped: boolean; error: string | null }>('running_work', 'stop', { processId }, STOP_TIMEOUT_MS);
            if (error) throw new Error(error);
            return stopped;
        }
        try {
            for (const command of commands) {
                const snapshot = await this.trees.get(command);
                if (!snapshot?.tree.members.length) {
                    if (this.isAlive(command.pid)) throw new Error('This command cannot be stopped here: its process could not be identified.');
                    continue;
                }
                const members = [];
                for (const member of snapshot.tree.members) {
                    const identity = snapshot.identities.get(member.pid);
                    if (!identity) {
                        if (this.isAlive(member.pid)) throw new Error('This command cannot be stopped here: its process could not be identified.');
                        continue;
                    }
                    if (await this.readIdentity(member.pid) === identity) members.push(member);
                }
                const result = await this.terminateTree({ ...snapshot.tree, members });
                if (result.survivors.length > 0) throw new Error('The background command is still running after Stop.');
                // The process list can drop a killed process before it has
                // finished exiting (Windows: `taskkill /F` returns while the
                // process is still ending), so give the killed members a short
                // fixed time to be gone before calling Stop a failure.
                const deadline = Date.now() + STOP_EXIT_WAIT_MS;
                for (const member of members) {
                    while (this.isAlive(member.pid) && await this.readIdentity(member.pid) === snapshot.identities.get(member.pid)) {
                        if (Date.now() >= deadline) throw new Error('The background command is still running after Stop.');
                        await new Promise(resolve => setTimeout(resolve, STOP_EXIT_POLL_MS));
                    }
                }
                const current = this.byChat.get(processId);
                if (current?.includes(command)) {
                    const remaining = current.filter(entry => entry !== command);
                    if (remaining.length) this.byChat.set(processId, remaining);
                    else this.byChat.delete(processId);
                    this.notify(processId);
                }
            }
        } finally {
            this.sweep();
        }
        return true;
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

    private markUnstoppable(processId: string, command: BackgroundCommand): void {
        if (!this.get(processId).includes(command)) return;
        command.description = `${command.description ?? 'Command'} (cannot be stopped here)`;
        this.notify(processId);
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
