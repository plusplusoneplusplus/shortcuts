/**
 * Keeps coc-server's task queues equal to the ones here, when it owns them
 * (`COC_STORE_OWNER_QUEUE=server`), and starts the tasks it picks.
 *
 * Every change of a queue manager is made here first, then sent in order over
 * the internal channel as the method's name and arguments, with the time and
 * the new id it used. coc-server repeats it, stores it and decides what runs
 * next (`rust/server/src/task_queues.rs`). It asks with the `queue-start`
 * query, naming the last change it had: a decision made before a newer change
 * is refused, and it decides again. The task then runs on the `run-task` stream
 * if no runner in coc-server takes it, and coc-server ends it with `queue-change`.
 * A chat turn on that stream can have its middle run in coc-server
 * (`executors/server-turns.ts`).
 *
 * {@link QueueLink.stored} resolves once everything up to now is stored. A
 * task does its work, and an RPC answers, only after that.
 */
import type { EventEmitter } from 'events';
import { internalChannel } from '@plusplusoneplusplus/coc-native';
import { CancellationError } from '@plusplusoneplusplus/coc-core/runtime/cancellation';
import type { QueueDispatcher, QueueExecutor, QueuedTask, QueueChangeEvent, RepoQueueRegistry, TaskAmendment, TaskQueueManager } from '@plusplusoneplusplus/forge';
import { serverTurns } from '../executors/server-turns';
import { getServerLogger } from '../logging/server-logger';

/** Every method that changes a queue ({@link Unlisted} fails the build for a new one). */
export const QUEUE_OPERATIONS = [
    'enqueue', 'restoreQueueItems', 'beginExecution', 'endExecution', 'updateTask', 'amendTask', 'replaceBotControl',
    'removeTask', 'cancelTask', 'markStarted', 'markCompleted', 'markFailed', 'markRetry', 'requeueFromHistory',
    'returnToHistory', 'reActivate', 'freezeTask', 'unfreezeTask', 'admitTask', 'unadmitTask', 'insertPauseMarker',
    'removePauseMarker', 'moveToTop', 'moveUp', 'moveDown', 'moveToPosition', 'pause', 'resume', 'pauseAutopilot',
    'resumeAutopilot', 'setTaskDelayMinutes', 'skipTaskDelay', 'pauseRepo', 'resumeRepo', 'restoreRepoGate',
    'recordRepoGateBaseline', 'recordRepoGateCompletion', 'recordRepoGateSubmission', 'releaseRepoGate',
    'enterDrainMode', 'exitDrainMode', 'clear', 'clearHistory', 'removeHistoryEntry', 'forceFailRunning',
    'forceFailTask', 'reset',
] as const satisfies readonly (keyof TaskQueueManager)[];

type Operation = typeof QUEUE_OPERATIONS[number];
/** The rest of the class: reads, and `dequeue`, which only an executor's own loop calls. */
type Other = `${'get' | 'is' | 'has'}${string}` | 'size' | 'peek' | 'dequeue' | 'waitUntilIdle' | keyof EventEmitter;
type Unlisted = Exclude<keyof TaskQueueManager, Operation | Other>;
true satisfies [Unlisted] extends [never] ? true : Unlisted;

/** How long to wait before a batch that was not stored is sent again. */
const SEND_AGAIN_MS = 1_000;
/** How long closing waits for the last changes. */
const CLOSE_MS = 5_000;
/** The most operations, and about the most text, in one call. */
const BATCH = 500;
const BATCH_CHARS = 16 * 1024 * 1024;

interface Op {
    queue: number;
    seq?: number;
    repoId: string;
    rootPath: string;
    op: string;
    /** JSON text: coc-server stores the values with their keys in this order. */
    args: string;
    made?: string;
    now: number;
}

interface LinkedQueue {
    id: number;
    path: string;
    manager: TaskQueueManager;
    executor?: QueueExecutor;
    /** The last change sent, and how many wait to be. */
    seq: number;
    unsent: number;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** `args` as JSON text; what is left out at the end stays left out. */
function toJson(args: readonly unknown[]): string {
    let length = args.length;
    while (length > 0 && args[length - 1] === undefined) {length--;}
    return JSON.stringify(args.slice(0, length));
}

/** The names of the fields that `updates` clears, which JSON would drop. */
const cleared = (updates: object): string[] =>
    Object.entries(updates).filter(([, value]) => value === undefined).map(([key]) => key);

/** The arguments as coc-server takes them (`TaskQueue::apply`). */
function argsOf(op: Operation, args: unknown[]): string {
    switch (op) {
        case 'beginExecution': return toJson([(args[0] as QueuedTask).id]);
        case 'updateTask': return toJson([args[0], args[1], cleared(args[1] as object)]);
        case 'replaceBotControl': return toJson([args[0], args[2]]);
        case 'markFailed': return toJson([args[0], message(args[1])]);
        default: return toJson(args);
    }
}

/** What an amendment left in the task it changed. */
function amended(task: QueuedTask, amendment: TaskAmendment): string {
    return toJson([task.id, {
        processId: task.processId,
        ...(amendment.result !== undefined ? { result: task.result } : {}),
        ...(amendment.payload ? { payload: task.payload } : {}),
        ...(amendment.config ? { config: task.config } : {}),
    }]);
}

export interface QueueLinkOptions {
    maxHistorySize: number;
    /** The repo id of a queue's path now. */
    repoIdOf: (rootPath: string) => string;
}

export class QueueLink {
    private readonly queues = new Map<number, LinkedQueue>();
    private readonly byManager = new WeakMap<TaskQueueManager, LinkedQueue>();
    /** Path changes, which can be of a repo without a queue. */
    private readonly paths = { id: 0, seq: 0, unsent: 0 };
    /** The time of the operation that runs now. */
    private now: number | undefined;
    private pending: Op[] = [];
    private sending: Promise<void> | undefined;
    /** How many changes were made and how many of them are stored. */
    private made = 0;
    private sent = 0;
    private waiting: Array<{ upTo: number; resolve: () => void; reject: (error: Error) => void }> = [];
    private closed = false;
    /** The tasks coc-server started and has not had run yet. */
    private readonly begun = new WeakSet<QueuedTask>();

    constructor(private readonly registry: RepoQueueRegistry, private readonly options: QueueLinkOptions) {
        registry.on('repoAdded', (path: string) => this.attach(path, registry.getQueueForRepo(path)));
    }

    /** The clock of the queue managers: an operation has one time, the same on both sides. */
    readonly clock = (): number => this.now ?? Date.now();

    /** Repeat the changes of the queue at `path` in coc-server, from its first. */
    private attach(path: string, manager: TaskQueueManager): void {
        const queue: LinkedQueue = { id: this.queues.size + 1, path, manager, seq: 0, unsent: 0 };
        this.queues.set(queue.id, queue);
        this.byManager.set(manager, queue);
        this.push(queue, 'open', toJson([this.options.maxHistorySize]));

        // What an operation that throws has changed: a listener can throw after the change.
        let changes = 0;
        let added: QueuedTask | undefined;
        manager.prependListener('change', ({ type, task }: QueueChangeEvent) => {
            changes++;
            if (type === 'added') {added = task;}
            if (type === 'removed' && task === added) {added = undefined;}
        });
        for (const op of QUEUE_OPERATIONS) {
            const run = manager[op].bind(manager) as (...args: unknown[]) => unknown;
            const recorded = (...args: unknown[]): unknown => {
                const outer = this.now;
                this.now ??= Date.now();
                try {
                    if (op === 'amendTask') {
                        const [task, amendment] = args as [QueuedTask, TaskAmendment];
                        const held = manager.getTask(task.id) === task;
                        const result = run(...args);
                        // A finished task whose id a new one has is only this process's.
                        if (held) {this.push(queue, op, amended(task, amendment));}
                        return result;
                    }
                    // Before it runs: a listener can make the next change meanwhile.
                    const entry = this.push(queue, op, argsOf(op, args));
                    const before = changes;
                    added = undefined;
                    try {
                        const result = run(...args);
                        if (entry && typeof result === 'string') {entry.made = result;}
                        return result;
                    } catch (error) {
                        const kept = op === 'enqueue' ? added !== undefined : op !== 'replaceBotControl' && changes > before;
                        if (entry && kept) {entry.made = (added as QueuedTask | undefined)?.id;}
                        else if (entry) {this.drop(queue, entry);}
                        throw error;
                    }
                } finally {
                    this.now = outer;
                }
            };
            Object.assign(manager, { [op]: recorded });
        }
    }

    /** A repo's folder moved; its queue, if it has one, moved with it. */
    repoPathChanged(repoId: string, rootPath: string): void {
        for (const [path, manager] of this.registry.getAllQueues()) {
            const queue = this.byManager.get(manager);
            if (queue) {queue.path = path;}
        }
        this.add(this.paths, { queue: 0, repoId, rootPath, op: 'moved', args: '[]', now: this.clock() });
    }

    /** What the executor of `manager` tells coc-server. */
    dispatcher(manager: TaskQueueManager): QueueDispatcher {
        const tell = (op: string, ...args: unknown[]): void => {
            const queue = this.byManager.get(manager);
            if (queue) {this.push(queue, op, toJson(args));}
        };
        return {
            started: (...args) => tell('startProcessing', ...args),
            stopped: () => tell('stopProcessing'),
        };
    }

    /** The id coc-server knows the queue of `manager` by. */
    idOf(manager: TaskQueueManager): number | undefined {
        return this.byManager.get(manager)?.id;
    }

    managerOf(id: number): TaskQueueManager | undefined {
        return this.queues.get(id)?.manager;
    }

    /** Start tasks of `manager` with `executor`. */
    runWith(manager: TaskQueueManager, executor: QueueExecutor): void {
        const queue = this.byManager.get(manager);
        if (queue) {queue.executor = executor;}
    }

    /** The `queue-start` query: start `item`, or only look at the clock when there is none. */
    async startNext(body: Record<string, unknown>): Promise<{ started: boolean; error?: string } | undefined> {
        const queue = this.queues.get(Number(body.queue));
        if (!queue) {return undefined;}
        // Decided before a change that is on its way.
        if (this.closed || queue.unsent > 0 || queue.seq !== body.seen) {return { started: false };}
        if (typeof body.item !== 'string') {
            // Reading ends the pauses and freezes whose time has come.
            queue.manager.getStats();
            return { started: false };
        }
        const { executor } = queue;
        const item = executor?.startItem(body.item);
        if (!executor || !item) {return { started: false };}
        // The database must say the task runs before it does anything.
        const error = await this.stored().then(() => undefined, message);
        if (error !== undefined) {return { started: true, error };}
        if (!('kind' in item)) {this.begun.add(item);}
        return { started: true };
    }

    /**
     * The `run-task` stream: run a task that `startNext` started, once, and send how it ended.
     * A chat turn of one of the `providers` it names is sent back for coc-server to run.
     */
    runTask(body: Record<string, unknown>, send: (line: unknown) => void): (() => void) | undefined {
        const { manager, executor } = this.queues.get(Number(body.queue)) ?? {};
        const task = manager?.getTask(String(body.task));
        // Stopped meanwhile, or run already.
        if (!executor || task?.status !== 'running' || !this.begun.delete(task)) {return undefined;}
        const failed = (error: unknown) => send(error instanceof CancellationError
            ? { outcome: 'cancelled' } : { outcome: 'failed', message: message(error ?? new Error('Unknown error')) });
        const providers = Array.isArray(body.providers) ? body.providers.map(String) : [];
        const withdraw = serverTurns().offer(task.id, providers, send);
        executor.runTask(task).finally(withdraw).then(
            async ({ success, result, error }) => {
                await this.stored();
                if (success) {send({ outcome: 'done', result: JSON.stringify(result) });}
                else {failed(error);}
            },
            failed,
        ).catch(failed);
        // The task goes on without the stream; only a stop ends it.
        return () => undefined;
    }

    /** Resolves once every change up to now is stored; rejects when it could not be. It is sent again then. */
    stored(): Promise<void> {
        if (!this.sending) {return Promise.resolve();}
        return new Promise((resolve, reject) => { this.waiting.push({ upTo: this.made, resolve, reject }); });
    }

    /** Send what is left, and nothing after it. */
    async close(): Promise<void> {
        this.closed = true;
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<void>(resolve => { timer = setTimeout(resolve, CLOSE_MS); });
        await Promise.race([this.stored().catch(() => undefined), late]);
        clearTimeout(timer);
    }

    private push(queue: LinkedQueue, op: string, args: string): Op | undefined {
        return this.add(queue, {
            queue: queue.id, repoId: this.options.repoIdOf(queue.path), rootPath: queue.path, op, args, now: this.clock(),
        });
    }

    private add(queue: { unsent: number }, op: Op): Op | undefined {
        if (this.closed) {return undefined;}
        this.pending.push(op);
        this.made++;
        queue.unsent++;
        // After the changes of this turn, in one call.
        this.sending ??= Promise.resolve().then(() => this.send());
        return op;
    }

    /** Forget an operation that changed nothing. Nothing was sent since it began: it ran in one go. */
    private drop(queue: LinkedQueue, op: Op): void {
        this.pending.splice(this.pending.lastIndexOf(op), 1);
        this.made--;
        queue.unsent--;
    }

    private takeBatch(): Op[] {
        let count = 0;
        let chars = 0;
        while (count < Math.min(this.pending.length, BATCH) && (count === 0 || chars < BATCH_CHARS)) {
            chars += this.pending[count++].args.length;
        }
        const batch = this.pending.splice(0, count);
        for (const op of batch) {
            const queue = this.queues.get(op.queue) ?? this.paths;
            op.seq = ++queue.seq;
            queue.unsent--;
        }
        return batch;
    }

    private async send(): Promise<void> {
        while (this.pending.length > 0) {
            const ops = this.takeBatch();
            for (let failures = 0; ; failures++) {
                const error = await internalChannel().call('queue', 'apply', { ops }).then(() => undefined, message);
                if (error === undefined) {break;}
                if (failures === 0) {getServerLogger().error({ error }, 'coc-server did not store the changes of the task queue');}
                this.waiting.splice(0).forEach(({ reject }) => reject(new Error(`The task queue could not be saved: ${error}`)));
                if (this.closed) {break;}
                await new Promise(resolve => { setTimeout(resolve, SEND_AGAIN_MS).unref(); });
            }
            this.sent += ops.length;
            while (this.waiting.length > 0 && this.waiting[0].upTo <= this.sent) {this.waiting.shift()!.resolve();}
        }
        this.sending = undefined;
    }
}
