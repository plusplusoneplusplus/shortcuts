import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    findManagedWhisperBinary,
    managedWhisperDir,
    startWhisperInstall,
    whisperInstaller,
    whisperInstallState,
    WHISPER_WINDOWS_ZIP_URL,
} from '../../../src/server/voice/whisper-install';

const tmpDirs: string[] = [];
function tmp(): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-whisper-install-'));
    tmpDirs.push(d);
    return d;
}
afterEach(() => {
    for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('whisperInstaller', () => {
    it('uses the zip on Windows, brew on macOS and nothing elsewhere', () => {
        expect(whisperInstaller('win32')).toBe('zip');
        expect(whisperInstaller('darwin')).toBe('brew');
        expect(whisperInstaller('linux')).toBe('none');
    });
});

describe('startWhisperInstall', () => {
    it('downloads and unpacks the Windows zip into the data folder', async () => {
        const dataDir = tmp();
        const urls: string[] = [];
        const calls: string[][] = [];
        const fetchImpl = (async (url: string) => {
            urls.push(url);
            return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-length': '4' } });
        }) as unknown as typeof fetch;
        const run = async (command: string, args: string[]) => {
            calls.push([path.basename(command), ...args.slice(0, 1)]);
            const dest = args[args.indexOf('-C') + 1];
            fs.mkdirSync(path.join(dest, 'Release'), { recursive: true });
            fs.writeFileSync(path.join(dest, 'Release', 'whisper-cli.exe'), '');
        };
        const job = startWhisperInstall(dataDir, { platform: 'win32', fetchImpl, run });
        expect(job).not.toBe(false);
        await job;
        expect(urls).toEqual([WHISPER_WINDOWS_ZIP_URL]);
        expect(calls[0][1]).toBe('-xf');
        expect(whisperInstallState(dataDir)).toMatchObject({ status: 'done', receivedBytes: 4, totalBytes: 4 });
        expect(findManagedWhisperBinary(dataDir, 'win32')).toBe(path.join(managedWhisperDir(dataDir), 'Release', 'whisper-cli.exe'));
        expect(fs.readdirSync(path.dirname(managedWhisperDir(dataDir)))).toEqual(['bin']);
    });

    it('fails without leaving files when the download fails', async () => {
        const dataDir = tmp();
        const fetchImpl = (async () => new Response('no', { status: 404 })) as unknown as typeof fetch;
        await startWhisperInstall(dataDir, { platform: 'win32', fetchImpl, run: async () => {} });
        expect(whisperInstallState(dataDir)).toMatchObject({ status: 'failed', error: 'Download failed: HTTP 404' });
        expect(fs.existsSync(path.join(dataDir, 'voice'))).toBe(true);
        expect(fs.readdirSync(path.join(dataDir, 'voice'))).toEqual([]);
    });

    it('runs brew install whisper-cpp on macOS', async () => {
        const dataDir = tmp();
        const calls: string[][] = [];
        await startWhisperInstall(dataDir, {
            platform: 'darwin',
            findBrew: () => '/opt/homebrew/bin/brew',
            run: async (command, args, env) => { calls.push([command, ...args]); expect(env.HOMEBREW_NO_AUTO_UPDATE).toBe('1'); },
        });
        expect(calls).toEqual([['/opt/homebrew/bin/brew', 'install', 'whisper-cpp']]);
        expect(whisperInstallState(dataDir)?.status).toBe('done');
    });

    it('explains how to get Homebrew when it is missing, and allows a retry', async () => {
        const dataDir = tmp();
        await startWhisperInstall(dataDir, { platform: 'darwin', findBrew: () => undefined, run: async () => {} });
        expect(whisperInstallState(dataDir)).toMatchObject({ status: 'failed' });
        expect(whisperInstallState(dataDir)?.error).toMatch(/Homebrew is not installed/);
        const retry = startWhisperInstall(dataDir, { platform: 'darwin', findBrew: () => '/usr/local/bin/brew', run: async () => {} });
        expect(retry).not.toBe(false);
        await retry;
        expect(whisperInstallState(dataDir)?.status).toBe('done');
    });

    it('refuses a second install while one runs', async () => {
        const dataDir = tmp();
        let finish!: () => void;
        const first = startWhisperInstall(dataDir, { platform: 'darwin', findBrew: () => 'brew', run: () => new Promise<void>(r => { finish = r; }) });
        expect(startWhisperInstall(dataDir, { platform: 'darwin' })).toBe(false);
        finish();
        await first;
    });

    it('is not offered on Linux', async () => {
        const dataDir = tmp();
        await startWhisperInstall(dataDir, { platform: 'linux' });
        expect(whisperInstallState(dataDir)?.error).toMatch(/Windows and macOS/);
    });
});
