import { describe, it, expect, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { findWhisperServerBinary, WhisperServerPool } from '../../../src/server/voice/whisper-server';

let tmp: string | undefined;
afterEach(() => {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    tmp = undefined;
});

class FakeChild extends EventEmitter {
    exitCode: number | null = null;
    stderr = new EventEmitter();
    kill = vi.fn(() => { this.exitCode = 0; this.emit('exit', 0); return true; });
}

function makePool(opts: { failStart?: boolean; idleMs?: number; text?: string } = {}) {
    const children: FakeChild[] = [];
    const spawnImpl = vi.fn((_bin: string, _args: string[]) => {
        const child = new FakeChild();
        children.push(child);
        if (opts.failStart) setTimeout(() => { child.stderr.emit('data', Buffer.from('failed to load model')); child.exitCode = 1; child.emit('exit', 1); }, 5);
        return child;
    });
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        if (opts.failStart) throw new Error('ECONNREFUSED');
        if (init?.method === 'POST') return new Response(JSON.stringify({ text: opts.text ?? ' hello\n world ' }), { status: 200 });
        return new Response('ok', { status: 200 });
    });
    let port = 40000;
    const pool = new WhisperServerPool({
        spawnImpl: spawnImpl as any,
        fetchImpl: fetchImpl as any,
        freePort: async () => ++port,
        idleMs: opts.idleMs,
    });
    return { pool, children, spawnImpl, fetchImpl };
}

const key = { binary: 'whisper-server', modelPath: 'ggml-base.en.bin', language: 'en' };
const wav = Buffer.from('RIFF....WAVE');

describe('findWhisperServerBinary', () => {
    it('finds whisper-server next to the CLI binary', () => {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-whisper-server-'));
        const cli = path.join(tmp, 'whisper-cli');
        fs.writeFileSync(cli, '');
        expect(findWhisperServerBinary(cli)).toBeUndefined();
        fs.writeFileSync(path.join(tmp, 'whisper-server'), '');
        expect(findWhisperServerBinary(cli)).toBe(path.join(tmp, 'whisper-server'));
        expect(findWhisperServerBinary(undefined)).toBeUndefined();
    });
});

describe('WhisperServerPool', () => {
    it('starts one loopback server and reuses it for later clips', async () => {
        const { pool, spawnImpl, fetchImpl } = makePool();
        expect(await pool.transcribe(key, wav)).toBe('hello world');
        expect(await pool.transcribe(key, wav)).toBe('hello world');
        expect(spawnImpl).toHaveBeenCalledTimes(1);
        const args = spawnImpl.mock.calls[0][1];
        expect(args).toEqual(expect.arrayContaining(['-m', 'ggml-base.en.bin', '-l', 'en', '--host', '127.0.0.1', '--port', '40001']));
        const posts = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST');
        expect(posts.map(([u]) => u)).toEqual(['http://127.0.0.1:40001/inference', 'http://127.0.0.1:40001/inference']);
        pool.stop();
    });

    it('sends the context prompt with the clip, and none when there is no prompt', async () => {
        const { pool, fetchImpl } = makePool();
        await pool.transcribe(key, wav, 'Open the GitHub PR for');
        await pool.transcribe(key, wav);
        const forms = fetchImpl.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => init!.body as FormData);
        expect(forms[0].get('prompt')).toBe('Open the GitHub PR for');
        expect(forms[1].has('prompt')).toBe(false);
        pool.stop();
    });

    it('drops a sound caption segment from the server text', async () => {
        const { pool } = makePool({ text: ' Run the tests in the sandbox.\n (upbeat music)\n' });
        expect(await pool.transcribe(key, wav)).toBe('Run the tests in the sandbox.');
        pool.stop();
    });

    it('restarts the server when the model changes', async () => {
        const { pool, children, spawnImpl } = makePool();
        await pool.transcribe(key, wav);
        await pool.transcribe({ ...key, modelPath: 'ggml-small.bin' }, wav);
        expect(spawnImpl).toHaveBeenCalledTimes(2);
        expect(children[0].kill).toHaveBeenCalled();
        pool.stop();
        expect(children[1].kill).toHaveBeenCalled();
    });

    it('stops the server after the idle time', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        try {
            const { pool, children } = makePool({ idleMs: 1000 });
            await pool.transcribe(key, wav);
            expect(pool.isRunning).toBe(true);
            await vi.advanceTimersByTimeAsync(1100);
            expect(children[0].kill).toHaveBeenCalled();
            expect(pool.isRunning).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('rejects with the server output when it exits during start-up', async () => {
        const { pool } = makePool({ failStart: true });
        await expect(pool.transcribe(key, wav)).rejects.toThrow(/exited with code 1: failed to load model/);
        expect(pool.isRunning).toBe(false);
    });
});
