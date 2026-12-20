/**
 * Process-tree cleanup used by Stop: only the stopped CLI's tree is touched,
 * on every platform, including children reparented away from it, children
 * spawned during the grace window, and recycled PIDs.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    captureProcessTree,
    defaultProcessTreeDeps,
    parsePsOutput,
    parseWindowsProcessList,
    terminateProcessTree,
    type ProcessRow,
    type ProcessTreeDeps,
} from '../../src/process-tree';

/** In-memory process table: signals remove rows unless a PID ignores SIGTERM. */
function fakeDeps(platform: NodeJS.Platform, initial: ProcessRow[], opts: { ignoreTerm?: number[] } = {}) {
    let rows = [...initial];
    const signals: Array<[number, string]> = [];
    const taskkills: number[] = [];
    const removeTree = (pid: number) => {
        const doomed = new Set<number>([pid]);
        let grew = true;
        while (grew) {
            grew = false;
            for (const row of rows) if (doomed.has(row.ppid) && !doomed.has(row.pid)) { doomed.add(row.pid); grew = true; }
        }
        rows = rows.filter(row => !doomed.has(row.pid));
    };
    const deps: ProcessTreeDeps = {
        platform,
        selfPid: 100,
        list: async () => [...rows],
        signal: (pid, signal) => {
            if (!rows.some(row => row.pid === pid)) throw new Error('ESRCH');
            signals.push([pid, signal]);
            if (signal === 'SIGTERM' && opts.ignoreTerm?.includes(pid)) return;
            rows = rows.filter(row => row.pid !== pid);
        },
        taskkill: async (pid) => { taskkills.push(pid); removeTree(pid); },
        sleep: async () => {},
    };
    return {
        deps,
        signals,
        taskkills,
        set: (next: ProcessRow[]) => { rows = next; },
        add: (row: ProcessRow) => { rows.push(row); },
        rows: () => rows,
    };
}

// pid 1 init; 50 shell that started CoC (ancestor); 100 CoC (self, group 50);
// 200 claude CLI (own group 200); 201 bash under claude; 202 vitest under bash;
// 203 setsid'd dev server under claude (own group 203);
// 300 another chat's claude (sibling, must survive).
const TABLE: ProcessRow[] = [
    { pid: 1, ppid: 0, pgid: 1, name: 'init' },
    { pid: 50, ppid: 1, pgid: 50, name: 'bash' },
    { pid: 100, ppid: 50, pgid: 50, name: 'node' },
    { pid: 200, ppid: 100, pgid: 200, name: 'claude' },
    { pid: 201, ppid: 200, pgid: 200, name: 'bash' },
    { pid: 202, ppid: 201, pgid: 200, name: 'node' },
    { pid: 203, ppid: 200, pgid: 203, name: 'node' },
    { pid: 300, ppid: 100, pgid: 300, name: 'claude' },
    { pid: 301, ppid: 300, pgid: 300, name: 'node' },
];

describe('process tree parsing', () => {
    it('parses ps rows with spaces in the command name and drops zombies', () => {
        expect(parsePsOutput('  1     0     1 Ss   init\n 42    1   42 S+   Google Chrome Helper\n 43   42   42 Z+   node\nbad line\n')).toEqual([
            { pid: 1, ppid: 0, pgid: 1, name: 'init' },
            { pid: 42, ppid: 1, pgid: 42, name: 'Google Chrome Helper' },
        ]);
    });

    it('parses Windows pid,ppid,name rows', () => {
        expect(parseWindowsProcessList('4,0,System\r\n1234,4,claude.exe\r\n\r\n')).toEqual([
            { pid: 4, ppid: 0, name: 'System' },
            { pid: 1234, ppid: 4, name: 'claude.exe' },
        ]);
    });
});

describe.each(['linux', 'darwin'] as const)('terminateProcessTree on %s', (platform) => {
    it('captures only the CLI and its descendants', async () => {
        const fake = fakeDeps(platform, TABLE);
        const snapshot = await captureProcessTree(200, fake.deps);
        expect(snapshot.members.map(m => m.pid).sort()).toEqual([200, 201, 202, 203]);
    });

    it('ends the tree, leaves other chats and CoC alone', async () => {
        const fake = fakeDeps(platform, TABLE);
        const snapshot = await captureProcessTree(200, fake.deps);
        const result = await terminateProcessTree(snapshot, {}, fake.deps);
        expect(result.survivors).toEqual([]);
        expect(fake.rows().map(r => r.pid).sort((a, b) => a - b)).toEqual([1, 50, 100, 300, 301]);
        expect(fake.signals.every(([, s]) => s === 'SIGTERM')).toBe(true);
    });

    it('still finds children reparented to init after the CLI exited', async () => {
        const fake = fakeDeps(platform, TABLE);
        const snapshot = await captureProcessTree(200, fake.deps);
        // CLI exits on its own; bash and the dev server are orphaned to init,
        // and the dev server forked a worker into its group meanwhile.
        fake.set([
            ...TABLE.filter(r => r.pid !== 200).map(r => (r.ppid === 200 ? { ...r, ppid: 1 } : r)),
            { pid: 204, ppid: 1, pgid: 203, name: 'node' },
        ]);
        await terminateProcessTree(snapshot, {}, fake.deps);
        expect(fake.rows().map(r => r.pid).sort((a, b) => a - b)).toEqual([1, 50, 100, 300, 301]);
    });

    it('escalates to SIGKILL for processes that ignore SIGTERM', async () => {
        const fake = fakeDeps(platform, TABLE, { ignoreTerm: [202] });
        const snapshot = await captureProcessTree(200, fake.deps);
        const result = await terminateProcessTree(snapshot, {}, fake.deps);
        expect(fake.signals).toContainEqual([202, 'SIGKILL']);
        expect(result.survivors).toEqual([]);
    });

    it('does not signal a recycled PID that now runs another program', async () => {
        const fake = fakeDeps(platform, TABLE);
        const snapshot = await captureProcessTree(200, fake.deps);
        fake.set([...TABLE.filter(r => r.pid < 200 || r.pid >= 300), { pid: 202, ppid: 1, pgid: 202, name: 'postgres' }]);
        const result = await terminateProcessTree(snapshot, {}, fake.deps);
        expect(result.signalled).toEqual([]);
        expect(fake.rows().some(r => r.pid === 202)).toBe(true);
    });

    it('never signals CoC, its ancestors or its process group', async () => {
        // A CLI left in CoC's own group (not detached) must not take the group down.
        const table = TABLE.map(r => (r.pid >= 200 && r.pid < 300 && r.pgid === 200 ? { ...r, pgid: 50 } : r));
        const fake = fakeDeps(platform, table);
        const snapshot = await captureProcessTree(200, fake.deps);
        await terminateProcessTree(snapshot, {}, fake.deps);
        expect(fake.signals.map(([pid]) => pid)).not.toContain(100);
        expect(fake.signals.map(([pid]) => pid)).not.toContain(50);
        expect(fake.rows().map(r => r.pid)).toEqual(expect.arrayContaining([1, 50, 100, 300, 301]));
    });

    it('refuses to treat CoC itself as the root', async () => {
        const fake = fakeDeps(platform, TABLE);
        expect((await captureProcessTree(100, fake.deps)).members).toEqual([]);
    });
});

describe('terminateProcessTree on win32', () => {
    const WIN: ProcessRow[] = TABLE.map(({ pgid: _pgid, ...row }) => row);

    it('runs taskkill /T once from the top of the remaining tree', async () => {
        const fake = fakeDeps('win32', WIN);
        const snapshot = await captureProcessTree(200, fake.deps);
        const result = await terminateProcessTree(snapshot, {}, fake.deps);
        expect(fake.taskkills).toEqual([200]);
        expect(fake.signals).toEqual([]);
        expect(result.survivors).toEqual([]);
        expect(fake.rows().map(r => r.pid).sort((a, b) => a - b)).toEqual([1, 50, 100, 300, 301]);
    });

    it('kills each orphaned branch when the CLI already exited', async () => {
        const fake = fakeDeps('win32', WIN);
        const snapshot = await captureProcessTree(200, fake.deps);
        fake.set(WIN.filter(r => r.pid !== 200));
        await terminateProcessTree(snapshot, {}, fake.deps);
        expect(fake.taskkills.sort()).toEqual([201, 203]);
        expect(fake.rows().map(r => r.pid).sort((a, b) => a - b)).toEqual([1, 50, 100, 300, 301]);
    });
});

// Real processes on this machine: a fixture tree owned by the test.
describe.skipIf(process.platform === 'win32')('terminateProcessTree with real processes', () => {
    const spawned: ChildProcess[] = [];
    let dir: string | undefined;

    afterEach(() => {
        for (const child of spawned) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
        spawned.length = 0;
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
        dir = undefined;
    });

    // A killed process whose new parent never reaps it (PID 1 in a bare container) stays a zombie: dead.
    const zombie = (pid: number) => { try { return /^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
    const alive = (pid: number) => { try { process.kill(pid, 0); return !zombie(pid); } catch { return false; } };

    it('ends a CLI-like tree with a detached grandchild and keeps a sibling', async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-tree-'));
        const pidFile = path.join(dir, 'pids');
        // root -> shell child -> sleeper grandchild, plus a detached (own
        // session) grandchild that ignores SIGTERM, like a stubborn server.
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
        // Let the shell start its grandchild.
        await new Promise(r => setTimeout(r, 300));

        const deps = defaultProcessTreeDeps();
        const snapshot = await captureProcessTree(root.pid!, deps);
        const members = snapshot.members.map(m => m.pid);
        expect(members).toEqual(expect.arrayContaining([root.pid, shellPid, serverPid]));
        expect(members.length).toBeGreaterThanOrEqual(4);
        expect(members).not.toContain(sibling.pid);
        expect(members).not.toContain(process.pid);

        const result = await terminateProcessTree(snapshot, { graceMs: 500 }, deps);
        expect(result.survivors).toEqual([]);
        for (const pid of members) expect(alive(pid)).toBe(false);
        expect(alive(sibling.pid!)).toBe(true);
        expect(alive(process.pid)).toBe(true);
    }, 30_000);
});
