import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export function browserMessage(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

interface Admission {
    viewId: string;
    sessionId?: string;
    error?: Error;
}

interface Pending {
    resolve(result: unknown): void;
    viewId?: string;
    sessionId?: string;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
    resultLimit: number;
}

export interface NativeBrowserProcessOptions<E extends Error> {
    /** Host-owned error type; the transport has no application or Electron dependency. */
    createError(reason: string, message: string): E;
    /** Engine label used in logs and errors. */
    name?: string;
    /** Ops scoped to one view: rejected with it, and a timeout fails only that request. */
    viewOps?: readonly string[];
    /** Ops whose replies may carry an image up to the capture budget. */
    captureOps?: readonly string[];
    /** Helper-specific failure reasons kept as-is; other unknown reasons become `runtime-crashed`. */
    reasons?: readonly string[];
}

/** Stdio JSON-line transport shared by native browser backends. */
export class NativeBrowserProcess<E extends Error> {
    private readonly name: string;
    private readonly viewOps: ReadonlySet<string>;
    private readonly captureOps: ReadonlySet<string>;
    private readonly reasons: ReadonlySet<string>;
    private child?: ChildProcessWithoutNullStreams;
    private starting?: Promise<void>;
    private sequence = 0;
    private readonly admissions = new Set<Admission>();
    private readonly pending = new Map<number, Pending>();
    private buffer = '';
    private discardingResult = false;
    private closing = false;
    private readyResolve?: () => void;
    private readyReject?: (error: Error) => void;
    private readyTimer?: ReturnType<typeof setTimeout>;

    constructor(
        private readonly binary: () => string,
        private readonly profile: string,
        private readonly onEvent: (message: Record<string, unknown>) => void,
        private readonly onFailure: (error: E) => void,
        private readonly options: NativeBrowserProcessOptions<E>,
    ) {
        this.name = options.name ?? 'Native browser';
        this.viewOps = new Set(options.viewOps ?? []);
        this.captureOps = new Set(options.captureOps ?? []);
        this.reasons = new Set(options.reasons ?? []);
    }

    get running(): boolean { return Boolean(this.child && !this.closing); }

    private start(): Promise<void> {
        if (this.starting) { return this.starting; }
        this.closing = false;
        this.buffer = '';
        this.discardingResult = false;
        this.starting = new Promise<void>((resolve, reject) => {
            this.readyResolve = resolve;
            this.readyReject = reject;
            this.readyTimer = setTimeout(() => this.fail(this.options.createError('startup-failed', `${this.name} startup timed out. Retry explicitly.`)), 20_000);
            let child: ChildProcessWithoutNullStreams;
            try { child = spawn(this.binary(), [this.profile], { stdio: 'pipe', windowsHide: true }); }
            catch (error) {
                this.fail(this.options.createError('native-unavailable', error instanceof Error ? error.message : String(error)));
                return;
            }
            this.child = child;
            child.stdout.setEncoding('utf8');
            child.stdout.on('data', (chunk: string) => { if (this.child === child) { this.read(chunk); } });
            child.stderr.on('data', (chunk: Buffer) => { if (this.child === child) { console.error(`[native-browser] ${this.name}:`, chunk.toString().trim()); } });
            child.stdin.on('error', error => { if (this.child === child) { this.fail(this.options.createError('runtime-crashed', error.message)); } });
            child.on('error', error => { if (this.child === child) { this.fail(this.options.createError('startup-failed', error.message)); } });
            child.on('exit', (code, signal) => {
                if (this.child !== child) { return; }
                this.child = undefined;
                if (!this.closing) { this.fail(this.options.createError('runtime-crashed', `${this.name} host stopped (${signal ?? code}). Retry explicitly.`)); }
                this.starting = undefined;
            });
        });
        // Spawn can fail synchronously before a caller receives the promise.
        const starting = this.starting;
        void starting.catch(() => { if (this.starting === starting) { this.starting = undefined; } });
        return this.starting;
    }

    private read(chunk: string): void {
        if (this.discardingResult) {
            const end = chunk.indexOf('\n');
            if (end < 0) return;
            this.discardingResult = false;
            chunk = chunk.slice(end + 1);
        }
        this.buffer += chunk;
        let end: number;
        while ((end = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, end);
            this.buffer = this.buffer.slice(end + 1);
            if (Buffer.byteLength(line, 'utf8') > this.resultLimit(line)) {
                if (!this.rejectOversizedResult(line)) return;
                continue;
            }
            let message: Record<string, unknown> | undefined;
            try { message = browserMessage(JSON.parse(line)); }
            catch { this.fail(this.options.createError('runtime-crashed', `${this.name} sent an invalid message.`)); return; }
            if (!message) { this.fail(this.options.createError('runtime-crashed', `${this.name} sent an invalid message.`)); return; }
            if (message.event === 'ready') {
                clearTimeout(this.readyTimer);
                this.readyResolve?.();
                this.readyResolve = undefined;
                this.readyReject = undefined;
            } else if (typeof message.id === 'number') {
                if (message.id === 0 && message.ok === false) {
                    this.fail(this.error(message));
                    return;
                }
                const pending = this.pending.get(message.id);
                if (pending) {
                    clearTimeout(pending.timer);
                    this.pending.delete(message.id);
                    if (message.ok === true) { pending.resolve(message.result); }
                    else { pending.reject(this.error(message)); }
                }
            } else if (typeof message.event === 'string') {
                if (message.event === 'popup-closed' && typeof message.viewId === 'string') {
                    this.rejectView(message.viewId);
                }
                const state = browserMessage(message.state);
                if (message.event === 'state' && state?.errorCode === 'runtime-crashed' && typeof message.viewId === 'string') {
                    this.rejectView(message.viewId, this.options.createError('runtime-crashed', typeof state.error === 'string' ? state.error : 'Browser page crashed.'));
                }
                this.onEvent(message);
            }
            else { this.fail(this.options.createError('runtime-crashed', `${this.name} sent an unexpected message.`)); return; }
        }
        if (Buffer.byteLength(this.buffer, 'utf8') > this.resultLimit(this.buffer)) {
            if (!this.rejectOversizedResult(this.buffer)) return;
            this.buffer = '';
            this.discardingResult = true;
        }
    }

    private resultLimit(line: string): number {
        const match = /^\{"id":(\d+),"ok":(?:true|false),/.exec(line.slice(0, 128));
        return match ? this.pending.get(Number(match[1]))?.resultLimit ?? 1_048_576 : 1_048_576;
    }

    private rejectOversizedResult(line: string): boolean {
        // Native correlated replies serialize id first; never interpret nested/page-owned ids.
        const match = /^\{"id":(\d+),"ok":(?:true|false),/.exec(line.slice(0, 128));
        const id = match ? Number(match[1]) : 0;
        const pending = this.pending.get(id);
        if (!Number.isSafeInteger(id) || id <= 0 || id > this.sequence || (pending && !pending.viewId)) {
            this.fail(this.options.createError('runtime-crashed', `${this.name} sent an oversized message.`));
            return false;
        }
        if (pending) {
            clearTimeout(pending.timer);
            this.pending.delete(id);
            pending.reject(this.options.createError('invalid', `${this.name} result exceeds the transport limit; return a smaller result.`));
        }
        return true;
    }

    private error(message: Record<string, unknown>): E {
        const reasons: string[] = ['missing-runtime', 'native-unavailable', 'profile-locked', 'startup-failed', 'runtime-crashed', 'cleanup-failed', 'not-found', 'no-window', 'invalid'];
        const reason = reasons.find(reason => reason === message.reason)
            ?? (typeof message.reason === 'string' && this.reasons.has(message.reason) ? message.reason : 'runtime-crashed');
        return this.options.createError(reason, typeof message.message === 'string' ? message.message : `${this.name} request failed.`);
    }

    private fail(error: E): void {
        clearTimeout(this.readyTimer);
        this.readyReject?.(error);
        this.readyReject = undefined;
        this.readyResolve = undefined;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
        this.onFailure(error);
        const child = this.child;
        this.child = undefined;
        this.starting = undefined;
        if (child) { child.kill(); }
    }

    rejectView(viewId: string, error: Error = this.options.createError('not-found', 'Browser tab closed during command.')): void {
        for (const admission of this.admissions) {
            if (admission.viewId === viewId) { admission.error = error; }
        }
        for (const [id, pending] of this.pending) {
            if (pending.viewId !== viewId) { continue; }
            clearTimeout(pending.timer);
            this.pending.delete(id);
            pending.reject(error);
        }
    }

    rejectSession(viewId: string, sessionId: string): void {
        const error = this.options.createError('not-found', 'Browser frame session detached during command.');
        for (const admission of this.admissions) {
            if (admission.viewId === viewId && admission.sessionId === sessionId) { admission.error = error; }
        }
        for (const [id, pending] of this.pending) {
            if (pending.viewId !== viewId || pending.sessionId !== sessionId) { continue; }
            clearTimeout(pending.timer);
            this.pending.delete(id);
            pending.reject(error);
        }
    }

    request(op: 'cdp' | 'capture-annotation' | 'evaluate' | 'view-state' | 'input' | 'screenshot' | 'cookie-count' | 'site-cookies' | 'site-info', payload: Record<string, unknown>): Promise<unknown>;
    request(op: string, payload?: Record<string, unknown>): Promise<void>;
    async request(op: string, payload: Record<string, unknown> = {}): Promise<unknown> {
        if (!this.child && op !== 'open' && op !== 'clear' && op !== 'import-profile-cookies') {
            throw this.options.createError('runtime-crashed', `${this.name} host is not running. Retry explicitly.`);
        }
        const viewRequest = this.viewOps.has(op);
        const admission: Admission | undefined = viewRequest && typeof payload.viewId === 'string'
            ? { viewId: payload.viewId, ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}) } : undefined;
        if (admission) { this.admissions.add(admission); }
        try { await this.start(); }
        finally { if (admission) { this.admissions.delete(admission); } }
        if (admission?.error) { throw admission.error; }
        const child = this.child;
        if (!child || this.closing) { throw this.options.createError('runtime-crashed', `${this.name} host is not running.`); }
        if (op === 'close' && typeof payload.viewId === 'string') { this.rejectView(payload.viewId); }
        const id = ++this.sequence;
        const line = JSON.stringify({ ...payload, id, op }) + '\n';
        if (Buffer.byteLength(line, 'utf8') > 1_048_576) {
            throw this.options.createError('invalid', `${this.name} command exceeds the transport limit; send a smaller command.`);
        }
        return new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                const error = this.options.createError('runtime-crashed', `${this.name} ${op} timed out after 60s. Retry explicitly.`);
                if (!viewRequest) { this.fail(error); return; }
                this.pending.delete(id);
                reject(error);
            }, 60_000);
            this.pending.set(id, {
                resolve, reject, timer, resultLimit: this.captureOps.has(op) ? 28_000_000 : 1_048_576,
                ...(viewRequest && typeof payload.viewId === 'string' ? { viewId: payload.viewId } : {}),
                ...(typeof payload.sessionId === 'string' ? { sessionId: payload.sessionId } : {}),
            });
            child.stdin.write(line, error => { if (error) { this.fail(this.options.createError('runtime-crashed', error.message)); } });
        });
    }

    async dispose(): Promise<void> {
        const child = this.child;
        if (!child) { return; }
        this.closing = true;
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(this.options.createError('not-found', `${this.name} host is closing.`));
        }
        this.pending.clear();
        // The quit acknowledgement and process exit can arrive in the same read turn.
        const id = ++this.sequence;
        await new Promise<void>((resolve, reject) => {
            if (child.exitCode !== null) {
                if (child.exitCode === 0) resolve();
                else reject(this.options.createError('cleanup-failed', `${this.name} stopped with code ${child.exitCode}.`));
                return;
            }
            const timer = setTimeout(() => {
                child.kill();
                reject(this.options.createError('cleanup-failed', `${this.name} did not stop. Close the app and retry cleanup.`));
            }, 10_000);
            child.once('exit', (code, signal) => {
                clearTimeout(timer);
                if (code === 0) resolve();
                else reject(this.options.createError('cleanup-failed', `${this.name} did not stop cleanly (${signal ?? code}).`));
            });
            child.stdin.write(JSON.stringify({ id, op: 'quit' }) + '\n', error => {
                if (error) {
                    clearTimeout(timer);
                    child.kill();
                    reject(this.options.createError('cleanup-failed', `Could not stop ${this.name}: ${error.message}`));
                }
            });
        });
        this.child = undefined;
        this.starting = undefined;
    }
}
