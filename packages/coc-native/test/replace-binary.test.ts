import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// @ts-expect-error — .mjs build scripts have no type declarations.
import { replaceBinary } from '../scripts/replace-binary.mjs';

describe('replaceBinary', () => {
    it.skipIf(process.platform === 'win32')('replaces a running executable without affecting it or its next launch', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-replace-binary-'));
        const destination = path.join(dir, 'node');
        fs.copyFileSync(process.execPath, destination);
        fs.chmodSync(destination, 0o755);
        const child = spawn(destination, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)']);
        try {
            const [chunk] = await Promise.race([
                once(child.stdout, 'data'),
                once(child, 'exit').then(([code, signal]) => {
                    throw new Error(`Helper exited before starting: ${code ?? signal}`);
                }),
            ]);
            expect(chunk.toString()).toContain('ready');
            const inode = fs.statSync(destination).ino;
            replaceBinary(process.execPath, destination);
            expect(fs.statSync(destination).ino).not.toBe(inode);
            expect(child.exitCode).toBeNull();
            const next = spawnSync(destination, ['-e', 'console.log("new")'], { encoding: 'utf8' });
            expect(next.status).toBe(0);
            expect(next.stdout.trim()).toBe('new');
            expect(fs.statSync(destination).mode & 0o777).toBe(0o755);
            expect(fs.readdirSync(dir)).toEqual(['node']);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, 'exit');
                child.kill();
                await exited;
            }
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('keeps the existing file and removes the temporary file when copying fails', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-replace-binary-'));
        const destination = path.join(dir, 'helper');
        const copy = vi.spyOn(fs, 'copyFileSync').mockImplementationOnce((_source, target) => {
            fs.writeFileSync(target, 'partial');
            throw new Error('copy failed');
        });
        try {
            fs.writeFileSync(destination, 'old');
            expect(() => replaceBinary(path.join(dir, 'source'), destination)).toThrow('copy failed');
            expect(fs.readFileSync(destination, 'utf8')).toBe('old');
            expect(fs.readdirSync(dir)).toEqual(['helper']);
        } finally {
            copy.mockRestore();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it.skipIf(process.platform !== 'win32')('explains when Windows cannot replace a running executable', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-replace-binary-'));
        const destination = path.join(dir, 'node.exe');
        fs.copyFileSync(process.execPath, destination);
        const child = spawn(destination, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)']);
        try {
            await Promise.race([
                once(child.stdout, 'data'),
                once(child, 'exit').then(([code, signal]) => {
                    throw new Error(`Helper exited before starting: ${code ?? signal}`);
                }),
            ]);
            expect(() => replaceBinary(process.execPath, destination)).toThrow(/stop the running helper and retry/i);
            expect(fs.existsSync(destination)).toBe(true);
            expect(fs.readdirSync(dir)).toEqual(['node.exe']);
        } finally {
            if (child.exitCode === null && child.signalCode === null) {
                const exited = once(child, 'exit');
                child.kill();
                await exited;
            }
            // Windows lets go of an exited program's file a moment after 'exit'; rm retries EPERM/EBUSY until then.
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
    });
});
