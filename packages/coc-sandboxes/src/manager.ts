/**
 * SandboxManager: turns a list of repo URLs into a sandbox, a folder of
 * worktrees made from a shared clone cache, and owns that cache, the disk
 * checks, the quotas and idle cleanup.
 *
 * Layout under `<location>` (`sandboxes.location`, default `<dataDir>/sandboxes`):
 *   - `repos/<host>/<path>.git`: one bare clone per URL, cloned on first use
 *     with this machine's own Git credentials and fetched before every sandbox;
 *   - `<id>/<repo>/`: one worktree per repo, all on the branch
 *     `coc/<slug>-<8hex>` (read-only repos are detached).
 *
 * Creating returns at once with status `preparing`; cloning, fetching and
 * worktree creation run in the background and end in `ready` or `failed`.
 *
 * The manager knows nothing about chats. The host supplies three things: a
 * record store, an activity source (is a chat running, when was the last one)
 * and hooks that run when a sandbox becomes ready or is removed (CoC uses them
 * to register and remove the sandbox's hidden workspace).
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { addWorktree, execGitAsync, removeWorktree, type WorktreeGitRunner } from '@plusplusoneplusplus/forge';
import type { CreateSandboxRequest, SandboxCapabilities, SandboxInfo, SandboxRepo } from '@plusplusoneplusplus/coc-client';
import { parseSandboxRepoUrl, type ParsedRepoUrl } from './repo-url';
import { resolveSandboxLocation } from './location';
import { baseRefError, buildWorktreeBranch } from './refs';

/** Runs git with `-C cwd`. `network` marks clone/fetch, which get no timeout and no prompts. */
export type SandboxGitRunner = (args: string[], cwd: string, opts?: { network?: boolean; timeout?: number }) => Promise<string>;

/** Runs `command` through the shell in `cwd`; `output` is the tail of stdout and stderr. */
export type SandboxSetupRunner = (command: string, cwd: string) => Promise<{ ok: boolean; output: string }>;

/** Where a sandbox repo copies ignored files from. */
export interface SandboxCopySource {
    /** The project's own folder for the repo. */
    from: string;
    /** Patterns as in `ProjectSandboxSetup.copy`. */
    patterns: string[];
}

/** Sandbox records, keyed by id. Removed sandboxes stay as `removed` records. */
export interface SandboxRecordStore {
    get(id: string): SandboxInfo | undefined;
    put(record: SandboxInfo): void;
    list(): SandboxInfo[];
}

/** What the host knows about work inside a sandbox. */
export interface SandboxActivity {
    /** Whether something (a chat) is running in the sandbox now. */
    isBusy(sandbox: SandboxInfo): Promise<boolean>;
    /** Latest activity in the sandbox (ms since epoch); `Infinity` while busy, 0 when none. */
    lastActivity(sandbox: SandboxInfo): Promise<number>;
}

export interface SandboxManagerOptions {
    dataDir: string;
    records: SandboxRecordStore;
    activity: SandboxActivity;
    maxSandboxes: () => number;
    /** Default maximum sandboxes per repo URL (`sandboxes.maxPerRepo`). */
    maxPerRepo?: () => number;
    /** Per-repo overrides text (`sandboxes.repoLimits`), one `host/owner/repo = N` per line. */
    repoLimits?: () => string | undefined;
    /** Free space to keep on the sandbox disk, in bytes (`sandboxes.minFreeGb`). */
    minFreeBytes?: () => number;
    /** Free bytes on the disk holding `dir` (tests replace it); undefined when unknown. */
    freeBytes?: (dir: string) => Promise<number | undefined>;
    /** `sandboxes.location` setting; empty means `<dataDir>/sandboxes`. Read for each new sandbox. */
    location?: () => string | undefined;
    git?: SandboxGitRunner;
    /** Runs a repo's setup command in its worktree (tests replace it). */
    runSetup?: SandboxSetupRunner;
    /** Runs once the worktrees are made and set up, before the sandbox is `ready`; a throw fails it. */
    onPrepared?: (sandbox: SandboxInfo) => Promise<void>;
    /** Runs after a sandbox's folder is deleted, before its record says `removed`. */
    onRemoved?: (sandbox: SandboxInfo) => Promise<void>;
    now?: () => string;
}

export interface AcquireOptions {
    /** Stored on the record as is (the host validates it). */
    origin?: SandboxInfo['origin'];
    /** Marks a sandbox made for this server's own project. */
    local?: boolean;
    /** Ignored files to copy in, one entry per requested repo. */
    copy?: Array<SandboxCopySource | undefined>;
}

/** A refusal the caller can show as is, with its HTTP status. */
export class SandboxError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

const MAX_REPOS = 20;
const MAX_SETUP_COMMAND = 2000;
const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
const SETUP_OUTPUT_CHARS = 4000;
const MAX_COPIED = 200;

const defaultRunSetup: SandboxSetupRunner = (command, cwd) => new Promise(resolve => {
    let output = '';
    const keep = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-SETUP_OUTPUT_CHARS * 2); };
    const child = spawn(command, [], { shell: true, cwd, env: process.env, windowsHide: true });
    const timer = setTimeout(() => {
        output += `\nStopped after ${SETUP_TIMEOUT_MS / 60000} minutes`;
        child.kill();
    }, SETUP_TIMEOUT_MS);
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', error => { clearTimeout(timer); resolve({ ok: false, output: `${output}${error.message}` }); });
    child.on('close', code => { clearTimeout(timer); resolve({ ok: code === 0, output }); });
});

const defaultGit: SandboxGitRunner = (args, cwd, opts) => execGitAsync(args, cwd, opts?.network
    ? { timeout: 0, env: { GIT_TERMINAL_PROMPT: '0' } }
    : opts?.timeout !== undefined ? { timeout: opts.timeout } : undefined);

/**
 * Whether an ignored path (repo-relative, `/`-separated) matches a copy
 * pattern. `*` and `?` stay within one segment, `**` crosses them; a pattern
 * without `/` matches the last segment at any depth. Patterns that climb out
 * of the repo match nothing.
 */
export function matchesCopyPattern(relPath: string, pattern: string): boolean {
    const clean = pattern.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
    if (!clean || clean.split('/').includes('..')) {return false;}
    const target = clean.includes('/') ? relPath : relPath.split('/').pop() ?? '';
    const source = clean.split(/(\*\*|\*|\?)/).map(part =>
        part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&'),
    ).join('');
    return new RegExp(`^${source}$`).test(target);
}

interface PlannedRepo {
    parsed: ParsedRepoUrl;
    name: string;
    baseRef?: string;
    readOnly: boolean;
    setupCommand?: string;
    copy?: SandboxCopySource;
}

export class SandboxManager {
    /** The Git runner every sandbox command goes through. */
    readonly git: SandboxGitRunner;
    /** The sandbox runner, shaped for forge's worktree helpers. */
    private readonly worktreeGit: WorktreeGitRunner = (args, cwd, opts) => this.git(args, cwd, { timeout: opts?.timeout });
    private readonly runSetup: SandboxSetupRunner;
    private readonly now: () => string;
    /** Serializes clone/fetch per shared clone folder. */
    private readonly cloneLocks = new Map<string, Promise<unknown>>();
    /** Background preparations, for tests and shutdown. */
    private readonly pending = new Map<string, Promise<void>>();
    /** Bytes held for checkouts being written now. */
    private reservedBytes = 0;

    constructor(private readonly options: SandboxManagerOptions) {
        this.git = options.git ?? defaultGit;
        this.runSetup = options.runSetup ?? defaultRunSetup;
        this.now = options.now ?? (() => new Date().toISOString());
    }

    /** Folder new sandboxes and shared clones go in. */
    get sandboxesDir(): string {
        return resolveSandboxLocation(this.options.dataDir, this.options.location?.());
    }

    /** Limits and disk state; the host adds whether hosting is on. */
    async capabilities(): Promise<Omit<SandboxCapabilities, 'enabled'>> {
        const location = this.sandboxesDir;
        const freeBytes = await this.freeBytes(location);
        return {
            maxSandboxes: this.options.maxSandboxes(),
            activeSandboxes: this.list().length,
            maxPerRepo: this.maxPerRepo(),
            location,
            ...(freeBytes !== undefined ? { freeBytes } : {}),
            minFreeBytes: this.minFreeBytes(),
        };
    }

    /** Validate, record and start preparing a sandbox. Resolves once the record exists. */
    async acquire(request: CreateSandboxRequest, options: AcquireOptions = {}): Promise<SandboxInfo> {
        const planned = this.planRepos(request).map((repo, index) => {
            const copy = options.copy?.[index];
            return copy && copy.patterns.length > 0 ? { ...repo, copy } : repo;
        });
        if (this.list().length >= this.options.maxSandboxes()) {
            throw new SandboxError(429, `This server already has ${this.options.maxSandboxes()} sandboxes; discard one first`);
        }
        this.assertRepoLimits(planned);

        const id = `sb${randomBytes(6).toString('hex')}`;
        const title = (typeof request.title === 'string' && request.title.trim()) ? request.title.trim().slice(0, 120) : planned[0].parsed.name;
        const rootPath = path.join(this.sandboxesDir, id);
        const now = this.now();
        const sandbox: SandboxInfo = {
            id,
            title,
            status: 'preparing',
            workspaceId: `sandbox-${id}`,
            rootPath,
            branch: buildWorktreeBranch(title, id),
            repos: planned.map(repo => ({
                url: repo.parsed.url,
                name: repo.name,
                path: path.join(rootPath, repo.name),
                readOnly: repo.readOnly,
                ...(repo.baseRef ? { baseRef: repo.baseRef } : {}),
            })),
            ...(options.origin ? { origin: options.origin } : {}),
            ...(options.local ? { local: true } : {}),
            createdAt: now,
            updatedAt: now,
        };
        this.save(sandbox);

        const work = this.prepare(sandbox, planned).finally(() => this.pending.delete(id));
        this.pending.set(id, work);
        return sandbox;
    }

    /** Wait for a sandbox's background preparation (tests, shutdown). */
    async waitForPrepared(id: string): Promise<void> {
        await this.pending.get(id);
    }

    get(id: string): SandboxInfo | undefined {
        return this.options.records.get(id);
    }

    /** Sandboxes that still exist (not removed), in store order. */
    list(): SandboxInfo[] {
        return this.options.records.list().filter(record => record.status !== 'removed');
    }

    /** Save a changed record (the host records pull requests this way). */
    save(record: SandboxInfo): void {
        this.options.records.put(record);
    }

    /**
     * Remove a sandbox: its worktrees, its branch, its folder. Refused while
     * it is busy, and, without `force`, while a writable worktree has
     * uncommitted changes.
     */
    async release(id: string, options: { force?: boolean } = {}): Promise<SandboxInfo> {
        const record = this.options.records.get(id);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (this.pending.has(id)) {throw new SandboxError(409, 'The sandbox is still being prepared');}
        if (await this.options.activity.isBusy(record)) {throw new SandboxError(409, 'A chat in this sandbox is still running');}

        const location = path.dirname(record.rootPath);
        for (const repo of record.repos) {
            if (!fs.existsSync(repo.path)) {continue;}
            const clone = clonePath(location, repo.url);
            if (!options.force && !repo.readOnly && await this.isDirty(repo)) {
                throw new SandboxError(409, `${repo.name} has uncommitted changes; discard with force to remove anyway`);
            }
            await removeWorktree(clone, repo.path, { force: true }, this.worktreeGit);
        }
        for (const repo of record.repos) {
            if (repo.readOnly) {continue;}
            const clone = clonePath(location, repo.url);
            if (!fs.existsSync(clone)) {continue;}
            await this.git(['branch', '-D', record.branch], clone).catch(() => undefined);
        }
        await fs.promises.rm(record.rootPath, { recursive: true, force: true });
        await this.options.onRemoved?.(record);

        const removed: SandboxInfo = { ...record, status: 'removed', updatedAt: this.now() };
        this.save(removed);
        return removed;
    }

    /**
     * Remove sandboxes with no activity for `idleDays` days. Kept: those still
     * busy, with uncommitted changes, or with commits that are in no pull
     * request. `include` narrows which sandboxes are considered. Returns the
     * removed ids.
     */
    async sweepIdle(idleDays: number, include: (sandbox: SandboxInfo) => boolean = () => true): Promise<string[]> {
        if (!(idleDays > 0)) {return [];}
        const cutoff = Date.parse(this.now()) - idleDays * 24 * 60 * 60 * 1000;
        const removed: string[] = [];
        for (const record of this.list()) {
            if (!include(record)) {continue;}
            if (this.pending.has(record.id) || record.status === 'preparing') {continue;}
            if (await this.lastActivity(record) > cutoff) {continue;}
            if (record.status === 'ready' && await this.hasUnsavedWork(record)) {continue;}
            try {
                await this.release(record.id, { force: true });
                removed.push(record.id);
            } catch {
                // A chat started meanwhile, or Git refused: try again next sweep.
            }
        }
        return removed;
    }

    async isDirty(repo: SandboxRepo): Promise<boolean> {
        return (await this.git(['status', '--porcelain'], repo.path)).trim().length > 0;
    }

    /** Whether the worktree has commits on top of its base. */
    async hasCommits(repo: SandboxRepo): Promise<boolean> {
        if (!repo.baseSha) {return false;}
        const count = (await this.git(['rev-list', '--count', `${repo.baseSha}..HEAD`], repo.path)).trim();
        return Number(count) > 0;
    }

    // ------------------------------------------------------------------

    /** Uncommitted changes, or commits with no pull request, in any writable repo. Unreadable worktrees count as work. */
    private async hasUnsavedWork(record: SandboxInfo): Promise<boolean> {
        for (const repo of record.repos) {
            if (repo.readOnly || !fs.existsSync(repo.path)) {continue;}
            try {
                if (await this.isDirty(repo)) {return true;}
                if (!repo.pullRequest && await this.hasCommits(repo)) {return true;}
            } catch {
                return true;
            }
        }
        return false;
    }

    /** Latest of the record's own update and the host's activity (ms). */
    private async lastActivity(record: SandboxInfo): Promise<number> {
        const own = Date.parse(record.updatedAt) || 0;
        const activity = await this.options.activity.lastActivity(record).catch(() => 0);
        return Math.max(own, activity);
    }

    private planRepos(request: CreateSandboxRequest): PlannedRepo[] {
        const repos = Array.isArray(request?.repos) ? request.repos : undefined;
        if (!repos || repos.length === 0) {throw new SandboxError(400, 'repos must list at least one repo');}
        if (repos.length > MAX_REPOS) {throw new SandboxError(400, `repos may list at most ${MAX_REPOS} repos`);}

        const used = new Set<string>();
        return repos.map((repo, index) => {
            const parsed = parseSandboxRepoUrl(repo?.url);
            if (!parsed.ok) {throw new SandboxError(400, `repos[${index}]: ${parsed.error}`);}
            let baseRef: string | undefined;
            if (repo.baseRef !== undefined && repo.baseRef !== null && repo.baseRef !== '') {
                if (typeof repo.baseRef !== 'string') {throw new SandboxError(400, `repos[${index}]: baseRef must be a string`);}
                const trimmed = repo.baseRef.trim();
                const error = trimmed ? baseRefError(trimmed) : undefined;
                if (error) {throw new SandboxError(400, `repos[${index}]: ${error}`);}
                baseRef = trimmed || undefined;
            }
            let name = parsed.value.name;
            for (let n = 2; used.has(name.toLowerCase()); n++) {name = `${parsed.value.name}-${n}`;}
            used.add(name.toLowerCase());
            let setupCommand: string | undefined;
            if (repo.setupCommand !== undefined && repo.setupCommand !== null) {
                if (typeof repo.setupCommand !== 'string') {throw new SandboxError(400, `repos[${index}]: setupCommand must be a string`);}
                if (repo.setupCommand.length > MAX_SETUP_COMMAND) {throw new SandboxError(400, `repos[${index}]: setupCommand is longer than ${MAX_SETUP_COMMAND} characters`);}
                setupCommand = repo.setupCommand.trim() || undefined;
            }
            return { parsed: parsed.value, name, baseRef, readOnly: repo.readOnly === true, ...(setupCommand ? { setupCommand } : {}) };
        });
    }

    private maxPerRepo(): number {
        return this.options.maxPerRepo?.() ?? 5;
    }

    private minFreeBytes(): number {
        return Math.max(0, this.options.minFreeBytes?.() ?? 0);
    }

    private freeBytes(dir: string): Promise<number | undefined> {
        return (this.options.freeBytes ?? diskFreeBytes)(dir).catch(() => undefined);
    }

    /** Refuse when any requested repo already has its maximum number of sandboxes. */
    private assertRepoLimits(planned: PlannedRepo[]): void {
        const overrides = parseRepoLimits(this.options.repoLimits?.() ?? '');
        const counts = new Map<string, number>();
        for (const record of this.list()) {
            const keys = new Set(record.repos.map(repo => {
                const parsed = parseSandboxRepoUrl(repo.url);
                return parsed.ok ? repoKey(parsed.value) : '';
            }));
            for (const key of keys) {if (key) {counts.set(key, (counts.get(key) ?? 0) + 1);}}
        }
        for (const key of new Set(planned.map(repo => repoKey(repo.parsed)))) {
            const limit = overrides.get(key) ?? this.maxPerRepo();
            if ((counts.get(key) ?? 0) >= limit) {
                throw new SandboxError(429, `${key} already has ${limit} sandboxes on this server (Admin > Sandboxes); discard one first`);
            }
        }
    }

    /** Bytes a checkout of `sha` takes: the sum of its file sizes, read from Git without touching disk. */
    private async checkoutSize(clone: string, sha: string): Promise<number> {
        const out = await this.git(['ls-tree', '-r', '-l', '--full-tree', sha], clone);
        let total = 0;
        for (const line of out.split('\n')) {
            const size = Number(line.split(/\s+/)[3]);
            if (Number.isFinite(size)) {total += size;}
        }
        return total;
    }

    /**
     * Hold `bytes` for a checkout about to be written, or refuse when the disk
     * holding the sandbox location would be left with less than the reserve.
     * Concurrent preparations count each other's held bytes.
     */
    private async reserveSpace(location: string, bytes: number): Promise<void> {
        const free = await this.freeBytes(location);
        const reserve = this.minFreeBytes();
        if (free !== undefined && free - this.reservedBytes - bytes < reserve) {
            throw new Error(`Not enough disk space: the checkouts need ${formatGb(bytes)}, ${formatGb(Math.max(0, free - this.reservedBytes))} is free at ${location}, and ${formatGb(reserve)} must stay free (Admin > Sandboxes)`);
        }
        this.reservedBytes += bytes;
    }

    private async prepare(sandbox: SandboxInfo, planned: PlannedRepo[]): Promise<void> {
        try {
            await fs.promises.mkdir(sandbox.rootPath, { recursive: true });
            const resolved: Array<{ clone: string; baseSha: string }> = [];
            let sizeBytes = 0;
            for (const repo of planned) {
                const clone = await this.ensureClone(path.dirname(sandbox.rootPath), repo.parsed);
                const baseSha = await this.resolveBase(clone, repo.baseRef);
                sizeBytes += await this.checkoutSize(clone, baseSha);
                resolved.push({ clone, baseSha });
            }
            await this.reserveSpace(path.dirname(sandbox.rootPath), sizeBytes);
            const repos: SandboxRepo[] = [];
            try {
                for (const [index, repo] of planned.entries()) {
                    const { clone, baseSha } = resolved[index];
                    const target = sandbox.repos[index].path;
                    await addWorktree(clone, repo.readOnly
                        ? { path: target, base: baseSha, detach: true }
                        : { path: target, base: baseSha, branch: sandbox.branch }, this.worktreeGit);
                    repos.push({ ...sandbox.repos[index], baseSha });
                }
            } finally {
                this.reservedBytes -= sizeBytes;
            }
            for (const [index, repo] of planned.entries()) {
                repos[index] = await this.setUp(repos[index], repo);
            }
            sandbox = { ...sandbox, sizeBytes };
            await this.options.onPrepared?.(sandbox);
            this.save({ ...sandbox, repos, status: 'ready', updatedAt: this.now() });
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.save({ ...sandbox, status: 'failed', error: message.slice(0, 2000), updatedAt: this.now() });
        }
    }

    /** Copy the repo's ignored files in, then run its setup command. Failures are recorded, not thrown. */
    private async setUp(repo: SandboxRepo, planned: PlannedRepo): Promise<SandboxRepo> {
        let next = repo;
        let copyError: string | undefined;
        if (planned.copy) {
            try {
                next = { ...next, copied: await this.copyIgnored(planned.copy, repo.path) };
            } catch (error) {
                copyError = `Copying ignored files failed: ${error instanceof Error ? error.message : String(error)}`;
            }
        }
        if (planned.setupCommand) {
            const result = await this.runSetup(planned.setupCommand, repo.path)
                .catch(error => ({ ok: false, output: error instanceof Error ? error.message : String(error) }));
            const output = [copyError, result.output.trim()].filter(Boolean).join('\n').slice(-SETUP_OUTPUT_CHARS);
            next = { ...next, setup: { command: planned.setupCommand, ok: result.ok && !copyError, ...(output ? { output } : {}) } };
        } else if (copyError) {
            next = { ...next, setup: { command: '', ok: false, output: copyError } };
        }
        return next;
    }

    /** Copy the ignored entries of `source.from` that match its patterns into `target`, never over existing files. */
    private async copyIgnored(source: SandboxCopySource, target: string): Promise<string[]> {
        const listed = await this.git(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], source.from);
        const copied: string[] = [];
        for (const entry of listed.split('\0')) {
            const rel = entry.replace(/\/+$/, '');
            if (!rel || rel.split('/').includes('.git')) {continue;}
            if (!source.patterns.some(pattern => matchesCopyPattern(rel, pattern))) {continue;}
            const dest = path.join(target, rel);
            if (fs.existsSync(dest)) {continue;}
            await fs.promises.mkdir(path.dirname(dest), { recursive: true });
            await fs.promises.cp(path.join(source.from, rel), dest, { recursive: true, errorOnExist: false, force: false });
            copied.push(rel);
            if (copied.length >= MAX_COPIED) {break;}
        }
        return copied;
    }

    /** The shared bare clone for a URL, cloned on first use and fetched otherwise. */
    private async ensureClone(location: string, parsed: ParsedRepoUrl): Promise<string> {
        const clone = clonePath(location, parsed.url);
        const previous = this.cloneLocks.get(clone) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(async () => {
            if (fs.existsSync(path.join(clone, 'HEAD'))) {
                await this.git(['fetch', '--quiet', 'origin'], clone, { network: true });
                return;
            }
            await fs.promises.rm(clone, { recursive: true, force: true });
            await fs.promises.mkdir(path.dirname(clone), { recursive: true });
            await this.git(['clone', '--quiet', '--bare', '--', parsed.url, clone], path.dirname(clone), { network: true });
            // A bare clone maps branches onto local branches; track them as
            // remote-tracking refs instead so fetches never touch sandbox branches.
            await this.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], clone);
            await this.git(['fetch', '--quiet', 'origin'], clone, { network: true });
        });
        this.cloneLocks.set(clone, run);
        try {
            await run;
        } finally {
            if (this.cloneLocks.get(clone) === run) {this.cloneLocks.delete(clone);}
        }
        return clone;
    }

    /** Commit for `baseRef` (a remote branch, tag or commit), or the remote's default branch. */
    private async resolveBase(clone: string, baseRef?: string): Promise<string> {
        const candidates: string[] = [];
        if (baseRef) {
            candidates.push(`refs/remotes/origin/${baseRef}`, `refs/tags/${baseRef}`, baseRef);
        } else {
            const head = (await this.git(['symbolic-ref', '--short', 'HEAD'], clone).catch(() => '')).trim();
            if (head) {candidates.push(`refs/remotes/origin/${head}`);}
            candidates.push('HEAD');
        }
        for (const candidate of candidates) {
            const sha = (await this.git(['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`], clone).catch(() => '')).trim();
            if (sha) {return sha;}
        }
        throw new Error(baseRef ? `Base ref "${baseRef}" does not resolve to a commit` : 'The repository has no commits');
    }
}

/** Shared bare clone of a URL under a sandbox location: `<location>/repos/<host>/<path>.git`. */
export function clonePath(location: string, url: string): string {
    const parsed = parseSandboxRepoUrl(url);
    if (!parsed.ok) {throw new Error(parsed.error);}
    const segments = [...parsed.value.segments];
    segments[segments.length - 1] = `${segments[segments.length - 1]}.git`;
    return path.join(location, 'repos', parsed.value.host, ...segments);
}

/** `host/owner/repo` for a parsed URL, lowercased: the key per-repo limits use. */
export function repoKey(parsed: ParsedRepoUrl): string {
    return [parsed.host, ...parsed.segments].join('/').toLowerCase();
}

/**
 * Parse `sandboxes.repoLimits`: one `repo = N` per line, where repo is
 * `host/owner/repo` or any URL the sandbox host accepts. Blank lines, `#`
 * comments and lines that do not parse are ignored.
 */
export function parseRepoLimits(text: string): Map<string, number> {
    const limits = new Map<string, number>();
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, '').trim();
        const match = /^(.+?)\s*=\s*(\d+)$/.exec(line);
        if (!match) {continue;}
        const target = match[1].trim();
        const parsed = parseSandboxRepoUrl(/^[a-z][a-z0-9+.-]*:\/\/|^[^/@\s]+@[^:/\s]+:/i.test(target) ? target : `https://${target}`);
        if (parsed.ok) {limits.set(repoKey(parsed.value), Number(match[2]));}
    }
    return limits;
}

/** Free bytes on the disk holding `dir` (its nearest existing ancestor). */
async function diskFreeBytes(dir: string): Promise<number | undefined> {
    let current = path.resolve(dir);
    while (!fs.existsSync(current)) {
        const parent = path.dirname(current);
        if (parent === current) {return undefined;}
        current = parent;
    }
    const stats = await fs.promises.statfs(current);
    return Number(stats.bavail) * Number(stats.bsize);
}

function formatGb(bytes: number): string {
    return `${(bytes / 1024 ** 3).toFixed(bytes < 1024 ** 3 ? 2 : 1)} GB`;
}
