import { spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

/** The first start on a busy Windows machine can take over 30 seconds. */
const START_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 60_000;
const STDERR_TAIL = 2000;
/** How long what a dead Chromium printed may still arrive. Helper processes can hold its output open for much longer. */
const LAST_OUTPUT_MS = 1000;
const APPARMOR_HELP = 'https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md';

export type CdpMessageListener = (method: string, params: Record<string, unknown>, sessionId?: string) => void;

interface PendingCall {
    resolve(result: Record<string, unknown>): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
}

export interface ChromiumProcessOptions {
    executable: string;
    /** Extra switches, for test environments that cannot run Chromium's sandbox. */
    args?: readonly string[];
    onEvent: CdpMessageListener;
    onExit(error: Error): void;
}

/**
 * One headless Chromium with an empty temporary profile. CDP runs over inherited pipes, so no
 * port is ever opened for it, and Chromium's own sandbox stays on.
 */
export class ChromiumProcess {
    private nextId = 1;
    private readonly pending = new Map<number, PendingCall>();
    private stderr = '';
    private sandboxBlocked = false;
    private exited?: Error;
    private readonly cleaned: Promise<void>;
    private finishCleanup!: () => void;

    private constructor(private readonly child: ChildProcess, private readonly profile: string, private readonly options: ChromiumProcessOptions) {
        this.cleaned = new Promise(resolve => { this.finishCleanup = resolve; });
        const decoder = new StringDecoder('utf8');
        let buffered: string[] = [];
        (child.stdio[4] as Readable).on('data', (chunk: Buffer) => {
            const parts = decoder.write(chunk).split('\0');
            for (let index = 0; index < parts.length - 1; index++) {
                buffered.push(parts[index]);
                const message = buffered.join('');
                buffered = [];
                this.receive(message);
            }
            if (parts.at(-1)) buffered.push(parts.at(-1)!);
        });
        child.stderr!.setEncoding('utf8').on('data', (text: string) => {
            const output = this.stderr + text;
            // Remembered, since what Chromium prints after it can push it out of the tail.
            this.sandboxBlocked ||= output.includes('No usable sandbox');
            this.stderr = output.slice(-STDERR_TAIL);
        });
        // Writing to a dying process reports through `exit`; an unhandled stream error would take the server down.
        for (const stream of child.stdio) stream?.on('error', () => {});
        child.once('error', error => { this.exit(new Error(`Could not start Chromium: ${error.message}`)); this.clean(); });
        const ended = (code: number | null, signal: NodeJS.Signals | null) => this.exit(new Error(this.sandboxBlocked
            ? `The system on this server blocks the sandbox of ${options.executable}, so the browser cannot start. Ubuntu 23.10 and later do this to browsers without an AppArmor profile. `
                + `Install Google Chrome, which has one, or add a profile for this browser: ${APPARMOR_HELP}`
            : `Chromium stopped (${signal ?? `exit code ${code}`})${this.stderr.trim() ? `: ${this.stderr.trim()}` : ''}`));
        child.once('close', ended);
        child.once('exit', (code, signal) => {
            setTimeout(ended, LAST_OUTPUT_MS, code, signal).unref();
            this.clean();
        });
    }

    static async start(options: ChromiumProcessOptions): Promise<ChromiumProcess> {
        const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-browser-'));
        const child = spawn(options.executable, [
            '--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`,
            '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
            '--disable-sync', '--disable-extensions', '--password-store=basic', '--use-mock-keychain', '--mute-audio',
            // As in Electron, going back loads the page anew, which frame tracking relies on.
            '--disable-features=BackForwardCache',
            // Pages no viewer is watching still run their timers and animations for the agent.
            '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
            ...options.args ?? [], '--no-startup-window',
        ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], windowsHide: true });
        const process = new ChromiumProcess(child, profile, options);
        try {
            await process.send('Browser.getVersion', {}, undefined, START_TIMEOUT_MS);
        } catch (error) {
            void process.stop();
            throw error;
        }
        return process;
    }

    send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<Record<string, unknown>> {
        if (this.exited) return Promise.reject(this.exited);
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Browser command ${method} timed out`));
            }, timeoutMs);
            timer.unref();
            this.pending.set(id, { resolve, reject, timer });
            (this.child.stdio[3] as Writable).write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
        });
    }

    /**
     * Ends Chromium. For its user it is gone at once, since a killed Chromium can take half a minute
     * to disappear on a busy Windows machine. Resolves when it has, and its profile is deleted.
     */
    stop(): Promise<void> {
        this.child.kill('SIGKILL');
        this.exit(new Error('The browser was stopped'));
        return this.cleaned;
    }

    private receive(text: string): void {
        if (this.exited) return;
        const message = JSON.parse(text) as { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
        if (message.id === undefined) {
            if (message.method) this.options.onEvent(message.method, message.params ?? {}, message.sessionId);
            return;
        }
        const call = this.pending.get(message.id);
        if (!call) return;
        this.pending.delete(message.id);
        clearTimeout(call.timer);
        if (message.error) call.reject(new Error(message.error.message ?? 'Browser command failed'));
        else call.resolve(message.result ?? {});
    }

    private exit(error: Error): void {
        if (this.exited) return;
        this.exited = error;
        for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(error); }
        this.pending.clear();
        for (const stream of this.child.stdio) stream?.destroy();
        this.options.onExit(error);
    }

    private clean(): void {
        // Helper processes can still be writing the profile for a while after the main process is gone.
        fs.rm(this.profile, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }, () => this.finishCleanup());
    }
}
