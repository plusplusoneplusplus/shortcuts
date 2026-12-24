/**
 * Process-tree cleanup through the addon: real processes, only the captured
 * tree ends (a detached grandchild that ignores SIGTERM included), a sibling
 * and this process survive.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { captureProcessTree, loadNativeProcessTree, processBirths, terminateProcessTree } from '../src/process-tree';

describe('process tree capability', () => {
    it('loads', () => {
        expect(typeof loadNativeProcessTree().captureProcessTree).toBe('function');
    });

    it('captures nothing for a missing root or this process', async () => {
        expect((await captureProcessTree(0x7ffffff0)).members).toEqual([]);
        expect((await captureProcessTree(process.pid)).members).toEqual([]);
    });

    it('does nothing with an empty snapshot', async () => {
        expect(await terminateProcessTree({ rootPid: 1, members: [] })).toEqual({ signalled: [], survivors: [] });
    });

    // Stop compares these before it ends a command a chat left running, so a
    // PID that another program got meanwhile is left alone.
    it('reads when running processes started, the same each time, and leaves out ended ones', async () => {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        try {
            await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
            const pid = child.pid!;
            const first = await processBirths([pid, process.pid, 0x7ffffff0]);
            expect(Object.keys(first).sort()).toEqual([String(pid), String(process.pid)].sort());
            expect(first[String(pid)]).toMatch(/\S/);
            expect(first[String(pid)]).not.toBe(first[String(process.pid)]);
            expect((await processBirths([pid]))[String(pid)]).toBe(first[String(pid)]);
            const exited = new Promise(resolve => child.once('exit', resolve));
            child.kill('SIGKILL');
            await exited;
            // Asked alone, an ended process may also fail the read (`ps` finds nothing).
            expect(await processBirths([pid, process.pid])).toEqual({ [String(process.pid)]: first[String(process.pid)] });
        } finally {
            child.kill('SIGKILL');
        }
    });
});

describe.skipIf(process.platform === 'win32')('process tree with real processes', () => {
    const spawned: ChildProcess[] = [];
    let dir: string | undefined;

    afterEach(() => {
        for (const child of spawned) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
        spawned.length = 0;
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
        dir = undefined;
    });

    // A killed process nobody reaps (PID 1 in a bare container) stays a zombie: dead.
    const zombie = (pid: number) => { try { return /^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
    const alive = (pid: number) => { try { process.kill(pid, 0); return !zombie(pid); } catch { return false; } };

    it('ends a CLI-like tree with a detached grandchild and keeps a sibling', async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-tree-'));
        const pidFile = path.join(dir, 'pids');
        const script = `
            const { spawn } = require('child_process');
            const fs = require('fs');
            const sleeper = 'setInterval(() => {}, 1000)';
            const shell = spawn(process.execPath, ['-e', "require('child_process').spawn(process.execPath, ['-e', " + JSON.stringify(sleeper) + "], { stdio: 'ignore' }); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
            const server = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore', detached: true });
            fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([shell.pid, server.pid]));
            setInterval(() => {}, 1000);
        `;
        const root = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
        const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        spawned.push(root, sibling);
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
        const [shellPid, serverPid] = JSON.parse(fs.readFileSync(pidFile, 'utf8')) as number[];
        await new Promise(r => setTimeout(r, 300));

        const snapshot = await captureProcessTree(root.pid!);
        const members = snapshot.members.map(m => m.pid);
        expect(members).toEqual(expect.arrayContaining([root.pid, shellPid, serverPid]));
        expect(members.length).toBeGreaterThanOrEqual(4);
        expect(members).not.toContain(sibling.pid);
        expect(members).not.toContain(process.pid);
        expect(snapshot.members.find(m => m.pid === serverPid)?.pgid).toBe(serverPid);

        const result = await terminateProcessTree(snapshot, { graceMs: 500 });
        expect(result.survivors).toEqual([]);
        expect(result.signalled).toEqual(expect.arrayContaining([root.pid, serverPid]));
        for (const pid of members) expect(alive(pid)).toBe(false);
        expect(alive(sibling.pid!)).toBe(true);
        expect(alive(process.pid)).toBe(true);
    }, 30_000);
});
