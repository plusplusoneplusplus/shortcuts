/**
 * Process-tree cleanup for one provider CLI process.
 *
 * Stop must end everything a chat's CLI started — background shells, test
 * runners, dev servers and their children — and nothing else. The CLI's own
 * shutdown does not reliably do that: a backgrounded shell can outlive it,
 * get reparented to init, and keep running (and holding memory) for hours.
 *
 * {@link captureProcessTree} snapshots the root and every descendant while the
 * root is still alive (once it exits, orphans can no longer be found by parent
 * id). {@link terminateProcessTree} later signals that set plus anything that
 * still descends from it or shares a process group led by one of its members.
 * It never signals the calling process, its ancestors, or its process group,
 * and it only signals a PID whose command name still matches the snapshot, so
 * a recycled PID that now belongs to another program is left alone.
 *
 * POSIX lists processes with `ps`; Windows uses `Get-CimInstance` and
 * `taskkill /T /F`.
 */

import { execFile } from 'child_process';

export interface ProcessRow {
    pid: number;
    ppid: number;
    /** Process group id (POSIX only). */
    pgid?: number;
    /** Executable name, used to detect a recycled PID. */
    name: string;
}

/** Platform hooks; injected by tests. */
export interface ProcessTreeDeps {
    platform: NodeJS.Platform;
    /** Every process on the machine. */
    list(): Promise<ProcessRow[]>;
    /** Send a signal to one PID (`-pgid` signals a group on POSIX). */
    signal(pid: number, signal: NodeJS.Signals): void;
    /** Windows: `taskkill /PID <pid> /T /F`. */
    taskkill(pid: number): Promise<void>;
    selfPid: number;
    sleep(ms: number): Promise<void>;
}

/** A frozen set of processes that belonged to one root when captured. */
export interface ProcessTreeSnapshot {
    rootPid: number;
    members: ProcessRow[];
}

export interface TerminateOptions {
    /** Wait between SIGTERM and SIGKILL. Default 1500 ms. */
    graceMs?: number;
}

export interface TerminateResult {
    /** PIDs that were signalled. */
    signalled: number[];
    /** PIDs still alive after SIGKILL. */
    survivors: number[];
}

function execText(file: string, args: string[], timeoutMs = 10_000): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
            if (err) reject(err);
            else resolve(String(stdout));
        });
    });
}

/**
 * Parse `ps -A -o pid=,ppid=,pgid=,stat=,comm=` output. Zombies (already
 * dead, waiting to be reaped) are dropped: they cannot be signalled further.
 */
export function parsePsOutput(text: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of text.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (!match || match[4].startsWith('Z')) continue;
        rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), name: match[5].trim() });
    }
    return rows;
}

/** Parse `Get-CimInstance Win32_Process | ConvertTo-Csv` style `pid,ppid,name` lines. */
export function parseWindowsProcessList(text: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of text.split(/\r?\n/)) {
        const match = /^"?(\d+)"?,"?(\d+)"?,"?(.*?)"?$/.exec(line.trim());
        if (!match) continue;
        rows.push({ pid: Number(match[1]), ppid: Number(match[2]), name: match[3] });
    }
    return rows;
}

export function defaultProcessTreeDeps(): ProcessTreeDeps {
    const platform = process.platform;
    return {
        platform,
        list: async () => platform === 'win32'
            ? parseWindowsProcessList(await execText('powershell.exe', [
                '-NoProfile', '-NonInteractive', '-Command',
                'Get-CimInstance Win32_Process | ForEach-Object { "{0},{1},{2}" -f $_.ProcessId,$_.ParentProcessId,$_.Name }',
            ], 20_000))
            : parsePsOutput(await execText('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,comm='])),
        signal: (pid, signal) => { process.kill(pid, signal); },
        taskkill: async (pid) => { await execText('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => undefined); },
        selfPid: process.pid,
        sleep: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    };
}

/** PIDs of `rootPid` and its descendants in `rows`. */
function descendants(rows: ProcessRow[], roots: Iterable<number>): Set<number> {
    const children = new Map<number, number[]>();
    for (const row of rows) {
        if (row.pid === row.ppid) continue;
        const list = children.get(row.ppid) ?? [];
        list.push(row.pid);
        children.set(row.ppid, list);
    }
    const seen = new Set<number>();
    const stack = [...roots];
    while (stack.length) {
        const pid = stack.pop()!;
        if (seen.has(pid)) continue;
        seen.add(pid);
        for (const child of children.get(pid) ?? []) stack.push(child);
    }
    return seen;
}

/** PIDs that must never be signalled: this process and its ancestors. */
function protectedPids(rows: ProcessRow[], selfPid: number): Set<number> {
    const byPid = new Map(rows.map(row => [row.pid, row]));
    const out = new Set<number>([selfPid, 0, 1]);
    let current = byPid.get(selfPid);
    while (current && !out.has(current.ppid)) {
        out.add(current.ppid);
        current = byPid.get(current.ppid);
    }
    return out;
}

/**
 * Snapshot `rootPid` and its descendants. Returns an empty member list when the
 * root is gone or the listing fails (nothing safe to kill).
 */
export async function captureProcessTree(rootPid: number, deps: ProcessTreeDeps = defaultProcessTreeDeps()): Promise<ProcessTreeSnapshot> {
    let rows: ProcessRow[];
    try {
        rows = await deps.list();
    } catch {
        return { rootPid, members: [] };
    }
    if (!rows.some(row => row.pid === rootPid)) return { rootPid, members: [] };
    const guard = protectedPids(rows, deps.selfPid);
    if (guard.has(rootPid)) return { rootPid, members: [] };
    const tree = descendants(rows, [rootPid]);
    return { rootPid, members: rows.filter(row => tree.has(row.pid) && !guard.has(row.pid)) };
}

/**
 * Live processes that still belong to the snapshot: members whose name still
 * matches, their current descendants, and members of process groups led by a
 * member (catches children already reparented away from the tree).
 */
function liveTargets(snapshot: ProcessTreeSnapshot, rows: ProcessRow[], selfPid: number): ProcessRow[] {
    const guard = protectedPids(rows, selfPid);
    const selfGroup = rows.find(row => row.pid === selfPid)?.pgid;
    const byPid = new Map(rows.map(row => [row.pid, row]));
    const alive = snapshot.members.filter(member => byPid.get(member.pid)?.name === member.name).map(member => member.pid);
    const groups = new Set(snapshot.members
        .filter(member => member.pgid !== undefined && member.pgid === member.pid && member.pgid !== selfGroup)
        .map(member => member.pid));
    const seeds = new Set<number>(alive);
    for (const row of rows) {
        if (row.pgid !== undefined && groups.has(row.pgid)) seeds.add(row.pid);
    }
    const tree = descendants(rows, seeds);
    return rows.filter(row => tree.has(row.pid) && !guard.has(row.pid));
}

/**
 * Terminate what is left of a snapshot: SIGTERM, wait, then SIGKILL whatever
 * survived (Windows: `taskkill /T /F` per remaining root). Safe to call when
 * the root has already exited.
 */
export async function terminateProcessTree(
    snapshot: ProcessTreeSnapshot,
    options: TerminateOptions = {},
    deps: ProcessTreeDeps = defaultProcessTreeDeps(),
): Promise<TerminateResult> {
    if (snapshot.members.length === 0) return { signalled: [], survivors: [] };
    const graceMs = options.graceMs ?? 1500;
    const list = async () => { try { return await deps.list(); } catch { return undefined; } };
    const signalled = new Set<number>();
    const send = (rows: ProcessRow[], signal: NodeJS.Signals) => {
        for (const row of rows) {
            try {
                deps.signal(row.pid, signal);
                signalled.add(row.pid);
            } catch {
                // Already gone or not ours to signal.
            }
        }
    };

    const first = await list();
    if (!first) return { signalled: [], survivors: [] };
    const targets = liveTargets(snapshot, first, deps.selfPid);
    if (targets.length === 0) return { signalled: [], survivors: [] };

    if (deps.platform === 'win32') {
        const targetSet = new Set(targets.map(row => row.pid));
        // taskkill /T walks from each top-most remaining member.
        for (const row of targets) {
            if (targetSet.has(row.ppid)) continue;
            await deps.taskkill(row.pid);
            signalled.add(row.pid);
        }
    } else {
        send(targets, 'SIGTERM');
    }

    await deps.sleep(graceMs);
    const after = await list();
    if (!after) return { signalled: [...signalled], survivors: [] };
    // Includes anything spawned during the grace window.
    const remaining = liveTargets(snapshot, after, deps.selfPid);
    if (remaining.length > 0) {
        if (deps.platform === 'win32') {
            for (const row of remaining) { await deps.taskkill(row.pid); signalled.add(row.pid); }
        } else {
            send(remaining, 'SIGKILL');
        }
        await deps.sleep(Math.min(graceMs, 500));
    }
    const final = (await list()) ?? [];
    const survivors = liveTargets(snapshot, final, deps.selfPid).map(row => row.pid);
    return { signalled: [...signalled], survivors };
}
