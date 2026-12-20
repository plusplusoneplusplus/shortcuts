/**
 * A warm whisper.cpp `whisper-server` for live dictation.
 *
 * `whisper-cli` loads the model on every run, which takes seconds for the
 * larger models; live dictation re-transcribes the phrase being spoken about
 * once a second, so CoC keeps one `whisper-server` process running with the
 * model loaded. It listens on loopback only, is restarted when the model or
 * language changes, and exits after a few idle minutes or with CoC.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { cleanWhisperOutput } from './whisper-cpp';

const SERVER_NAMES = ['whisper-server'];
/** Stop the warm server after this long without a request. */
export const WHISPER_SERVER_IDLE_MS = 3 * 60 * 1000;
/** Loading a large model from disk can take a while on a slow machine. */
const START_TIMEOUT_MS = 60_000;
const INFER_TIMEOUT_MS = 120_000;

/** `whisper-server` next to the whisper-cli binary (same install), if it is there. */
export function findWhisperServerBinary(cliBinary: string | undefined): string | undefined {
    if (!cliBinary) return undefined;
    const dir = path.dirname(cliBinary);
    const ext = path.extname(cliBinary);
    for (const name of SERVER_NAMES) {
        const candidate = path.join(dir, name + ext);
        try {
            if (fs.statSync(candidate).isFile()) return candidate;
        } catch { /* not here */ }
    }
    return undefined;
}

export interface WhisperServerKey {
    binary: string;
    modelPath: string;
    language: string;
}

export interface WhisperServerDeps {
    spawnImpl?: typeof spawn;
    fetchImpl?: typeof fetch;
    freePort?: () => Promise<number>;
    idleMs?: number;
}

function defaultFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            srv.close(() => resolve(port));
        });
    });
}

interface Running {
    key: string;
    child: ChildProcess;
    baseUrl: string;
    ready: Promise<void>;
}

/** One warm whisper-server at a time, keyed by binary + model + language. */
export class WhisperServerPool {
    private running: Running | undefined;
    private idleTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly spawnImpl: typeof spawn;
    private readonly fetchImpl: typeof fetch;
    private readonly freePort: () => Promise<number>;
    private readonly idleMs: number;

    constructor(deps: WhisperServerDeps = {}) {
        this.spawnImpl = deps.spawnImpl ?? spawn;
        this.fetchImpl = deps.fetchImpl ?? fetch;
        this.freePort = deps.freePort ?? defaultFreePort;
        this.idleMs = deps.idleMs ?? WHISPER_SERVER_IDLE_MS;
    }

    /** True while a server process is alive. */
    get isRunning(): boolean {
        return !!this.running;
    }

    /** Transcribe a WAV clip on the warm server, starting it first when needed. */
    async transcribe(key: WhisperServerKey, wav: Buffer, prompt?: string): Promise<string> {
        const server = await this.ensure(key);
        this.touch();
        const form = new FormData();
        form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'clip.wav');
        form.append('response_format', 'json');
        form.append('temperature', '0.0');
        if (prompt) form.append('prompt', prompt);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), INFER_TIMEOUT_MS);
        try {
            const res = await this.fetchImpl(`${server.baseUrl}/inference`, { method: 'POST', body: form, signal: ctrl.signal });
            if (!res.ok) throw new Error(`whisper-server returned HTTP ${res.status}`);
            const body = await res.json() as { text?: unknown; error?: unknown };
            if (typeof body.error === 'string') throw new Error(body.error);
            return cleanWhisperOutput(typeof body.text === 'string' ? body.text : '');
        } finally {
            clearTimeout(timer);
            this.touch();
        }
    }

    /** Stop the server process, if any. */
    stop(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        const r = this.running;
        this.running = undefined;
        if (r && r.child.exitCode === null) {
            try { r.child.kill(); } catch { /* already gone */ }
        }
    }

    private touch(): void {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this.stop(), this.idleMs);
        this.idleTimer.unref?.();
    }

    private async ensure(key: WhisperServerKey): Promise<Running> {
        const id = `${key.binary}\n${key.modelPath}\n${key.language}`;
        if (this.running?.key === id) {
            await this.running.ready;
            return this.running;
        }
        this.stop();
        const port = await this.freePort();
        const baseUrl = `http://127.0.0.1:${port}`;
        const args = ['-m', key.modelPath, '-l', key.language, '--host', '127.0.0.1', '--port', String(port), '-nt'];
        const child = this.spawnImpl(key.binary, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        let stderr = '';
        child.stderr?.on('data', (d: Buffer) => { stderr = (stderr + d.toString('utf8')).slice(-2000); });
        const exited = new Promise<never>((_, reject) => {
            child.once('error', reject);
            child.once('exit', (code) => reject(new Error(
                `whisper-server exited with code ${code}: ${stderr.trim().split(/\r?\n/).slice(-2).join(' ')}`,
            )));
        });
        exited.catch(() => { /* surfaced through ready */ });
        const ready = Promise.race([this.waitForPort(baseUrl), exited]);
        const running: Running = { key: id, child, baseUrl, ready };
        this.running = running;
        child.once('exit', () => { if (this.running === running) this.running = undefined; });
        try {
            await ready;
        } catch (err) {
            if (this.running === running) this.stop();
            throw err;
        }
        return running;
    }

    private async waitForPort(baseUrl: string): Promise<void> {
        const deadline = Date.now() + START_TIMEOUT_MS;
        while (Date.now() < deadline) {
            try {
                // Any HTTP answer means the model is loaded and the server listens.
                await this.fetchImpl(`${baseUrl}/`, { method: 'GET' });
                return;
            } catch { /* not listening yet */ }
            await new Promise(r => setTimeout(r, 200));
        }
        throw new Error('whisper-server did not start in time');
    }
}

let shared: WhisperServerPool | undefined;

/** The process-wide pool; its server is stopped when CoC exits. */
export function sharedWhisperServerPool(): WhisperServerPool {
    if (!shared) {
        shared = new WhisperServerPool();
        const pool = shared;
        process.once('exit', () => pool.stop());
    }
    return shared;
}
