/**
 * Repo sandbox host.
 *
 * `<location>` is `sandboxes.location` (default `<dataDir>/sandboxes`).
 *
 * Another CoC server asks this one for a sandbox: a set of repo URLs. This
 * server keeps one bare clone per URL under `<location>/repos/` (made
 * with its own Git credentials on first use, fetched before every sandbox) and
 * makes the sandbox folder `<location>/<id>/` with one worktree per
 * repo, all on the branch `coc/<slug>-<8hex>` (read-only repos are detached).
 *
 * The sandbox folder is registered as a hidden (`virtual`) workspace
 * `sandbox-<id>`, so chats queued with that workspace id run there with the
 * normal queue, process store, Git and PR flows, each sandbox on its own queue.
 *
 * Creating returns at once with status `preparing`; cloning, fetching and
 * worktree creation run in the background and end in `ready` or `failed`.
 * Records live in the shared `documents` table (collection `sandboxes`).
 * Sandboxes never touch the workspaces registered on this server.
 *
 * This server's own projects use the same sandboxes (`create(..., { local: true })`,
 * see `remote-project-chats.ts`). Those are marked `local` and work, and are swept,
 * even when hosting for other servers (`sandboxes.hostEnabled`) is off.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { addWorktree, execGitAsync, removeWorktree, type AIProcess, type ProcessStore, type WorktreeGitRunner } from '@plusplusoneplusplus/forge';
import type {
    SandboxApplyResult,
    CreateSandboxPullRequestsRequest,
    CreateSandboxRequest,
    SandboxPullRequestResult,
    SandboxCapabilities,
    SandboxChat,
    SandboxInfo,
    SandboxRepo,
} from '@plusplusoneplusplus/coc-client';
import { DocumentCollection } from '../storage/document-collection';
import { buildWorktreeBranch } from '../worktree/worktree-service';
import { parseWorktreeExecutionRequest } from '../worktree/worktree-request';
import { parseSandboxRepoUrl, type ParsedRepoUrl } from './sandbox-url';
import { resolveSandboxLocation } from './sandbox-location';
import { PROJECT_INSTRUCTIONS_MAX_LENGTH } from '../workspaces/repo-group-workspace';
import { createPullRequest, type CreatePullRequestInput, type CreatePullRequestResult } from '../git/create-pull-request-service';

/** Runs git with `-C cwd`. `network` marks clone/fetch, which get no timeout and no prompts. */
export type SandboxGitRunner = (args: string[], cwd: string, opts?: { network?: boolean; timeout?: number }) => Promise<string>;

export interface SandboxServiceOptions {
    dataDir: string;
    store: ProcessStore;
    isEnabled: () => boolean;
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
    /** Opens a pull request from a worktree's current branch (tests replace it). */
    createPr?: (input: CreatePullRequestInput) => Promise<CreatePullRequestResult>;
    now?: () => string;
}

/** Runs `command` through the shell in `cwd`; `output` is the tail of stdout and stderr. */
export type SandboxSetupRunner = (command: string, cwd: string) => Promise<{ ok: boolean; output: string }>;

/** Where a local sandbox repo copies ignored files from. */
export interface SandboxCopySource {
    /** The project's own folder for the repo. */
    from: string;
    /** Patterns as in `ProjectSandboxSetup.copy`. */
    patterns: string[];
}

/** A refusal the caller can show as is, with its HTTP status. */
export class SandboxError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

const COLLECTION = 'sandboxes';
/** Server-wide records: the `documents` table needs a workspace key. */
const RECORDS_KEY = '_server';
const MAX_REPOS = 20;
const RUNNING_STATUSES = ['queued', 'running', 'cancelling'] as const;
const MAX_SETUP_COMMAND = 2000;
const SETUP_TIMEOUT_MS = 30 * 60 * 1000;
const SETUP_OUTPUT_CHARS = 4000;
const MAX_COPIED = 200;

export const SANDBOX_WORKSPACE_PREFIX = 'sandbox-';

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

const defaultGit: SandboxGitRunner = (args, cwd, opts) => execGitAsync(args, cwd, opts?.network
    ? { timeout: 0, env: { GIT_TERMINAL_PROMPT: '0' } }
    : opts?.timeout !== undefined ? { timeout: opts.timeout } : undefined);

export function isSandboxWorkspaceId(workspaceId: string): boolean {
    return workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX);
}

interface PlannedRepo {
    parsed: ParsedRepoUrl;
    name: string;
    baseRef?: string;
    readOnly: boolean;
    setupCommand?: string;
    copy?: SandboxCopySource;
}

export class SandboxService {
    private readonly records: DocumentCollection<SandboxInfo>;
    private readonly git: SandboxGitRunner;
    /** The sandbox runner, shaped for forge's worktree helpers. */
    private readonly worktreeGit: WorktreeGitRunner = (args, cwd, opts) => this.git(args, cwd, { timeout: opts?.timeout });
    private readonly runSetup: SandboxSetupRunner;
    private readonly now: () => string;
    /** Serializes clone/fetch per shared clone folder. */
    private readonly cloneLocks = new Map<string, Promise<unknown>>();
    /** Background preparations, for tests and shutdown. */
    private readonly pending = new Map<string, Promise<void>>();

    constructor(private readonly options: SandboxServiceOptions) {
        this.records = new DocumentCollection<SandboxInfo>(options.store.getDatabase(), COLLECTION);
        this.git = options.git ?? defaultGit;
        this.runSetup = options.runSetup ?? defaultRunSetup;
        this.now = options.now ?? (() => new Date().toISOString());
    }

    /** Folder new sandboxes and shared clones go in. */
    get sandboxesDir(): string {
        return resolveSandboxLocation(this.options.dataDir, this.options.location?.());
    }

    /** Whether hosting is on (`sandboxes.hostEnabled`). */
    get enabled(): boolean {
        return this.options.isEnabled();
    }

    async capabilities(): Promise<SandboxCapabilities> {
        const location = this.sandboxesDir;
        const freeBytes = await this.freeBytes(location);
        return {
            enabled: this.options.isEnabled(),
            maxSandboxes: this.options.maxSandboxes(),
            activeSandboxes: this.activeRecords().length,
            maxPerRepo: this.maxPerRepo(),
            location,
            ...(freeBytes !== undefined ? { freeBytes } : {}),
            minFreeBytes: this.minFreeBytes(),
        };
    }

    /**
     * Validate, record and start preparing a sandbox. Resolves once the record exists.
     * `local` makes one for this server's own project, which needs no hosting switch;
     * only then does `copy` (one entry per requested repo) bring in ignored files.
     */
    async create(request: CreateSandboxRequest, options: { local?: boolean; copy?: Array<SandboxCopySource | undefined> } = {}): Promise<SandboxInfo> {
        if (!options.local) {this.assertEnabled();}
        const planned = this.planRepos(request).map((repo, index) => {
            const copy = options.local ? options.copy?.[index] : undefined;
            return copy && copy.patterns.length > 0 ? { ...repo, copy } : repo;
        });
        if (this.activeRecords().length >= this.options.maxSandboxes()) {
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
            workspaceId: `${SANDBOX_WORKSPACE_PREFIX}${id}`,
            rootPath,
            branch: buildWorktreeBranch(title, id),
            repos: planned.map(repo => ({
                url: repo.parsed.url,
                name: repo.name,
                path: path.join(rootPath, repo.name),
                readOnly: repo.readOnly,
                ...(repo.baseRef ? { baseRef: repo.baseRef } : {}),
            })),
            ...(request.origin ? { origin: sanitizeOrigin(request.origin) } : {}),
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

    async get(id: string): Promise<SandboxInfo | undefined> {
        const record = this.records.get(RECORDS_KEY, id);
        return record ? this.withChats(record) : undefined;
    }

    /** Sandboxes that still exist, newest first; optionally only one origin's (`server` or `server:project`). */
    async list(origin?: string): Promise<SandboxInfo[]> {
        const records = this.activeRecords()
            .filter(record => !origin || originKey(record) === origin || record.origin?.server === origin)
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        return Promise.all(records.map(record => this.withChats(record)));
    }

    /**
     * Remove a sandbox: its worktrees, its branch, its folder and its hidden
     * workspace. Refused while a chat in it is running, and, without `force`,
     * while a writable worktree has uncommitted changes.
     */
    async remove(id: string, options: { force?: boolean } = {}): Promise<SandboxInfo> {
        const record = this.records.get(RECORDS_KEY, id);
        this.assertEnabled(record);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (this.pending.has(id)) {throw new SandboxError(409, 'The sandbox is still being prepared');}
        const running = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, status: [...RUNNING_STATUSES], exclude: ['conversation'] });
        if (running.length > 0) {throw new SandboxError(409, 'A chat in this sandbox is still running');}

        for (const repo of record.repos) {
            if (!fs.existsSync(repo.path)) {continue;}
            const clone = clonePath(path.dirname(record.rootPath), parseSandboxRepoUrl(repo.url));
            if (!options.force && !repo.readOnly) {
                const dirty = (await this.git(['status', '--porcelain'], repo.path)).trim().length > 0;
                if (dirty) {throw new SandboxError(409, `${repo.name} has uncommitted changes; discard with force to remove anyway`);}
            }
            await removeWorktree(clone, repo.path, { force: true }, this.worktreeGit);
        }
        for (const repo of record.repos) {
            if (repo.readOnly) {continue;}
            const clone = clonePath(path.dirname(record.rootPath), parseSandboxRepoUrl(repo.url));
            if (!fs.existsSync(clone)) {continue;}
            await this.git(['branch', '-D', record.branch], clone).catch(() => undefined);
        }
        await fs.promises.rm(record.rootPath, { recursive: true, force: true });
        await this.options.store.removeWorkspace(record.workspaceId).catch(() => false);

        const removed: SandboxInfo = { ...record, status: 'removed', updatedAt: this.now() };
        this.save(removed);
        return removed;
    }

    /**
     * Push each writable repo's sandbox branch and open a pull request for it,
     * against the repo's base ref (or its default branch). Repos with no
     * commits or with uncommitted changes are reported, not touched.
     */
    async createPullRequests(id: string, request: CreateSandboxPullRequestsRequest = {}): Promise<{ sandbox: SandboxInfo; results: SandboxPullRequestResult[] }> {
        const record = this.records.get(RECORDS_KEY, id);
        this.assertEnabled(record);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (record.status !== 'ready') {throw new SandboxError(409, 'The sandbox is not ready');}
        const title = typeof request.title === 'string' && request.title.trim() ? request.title.trim().slice(0, 200) : record.title;
        const body = typeof request.body === 'string' ? request.body : undefined;
        const createPr = this.options.createPr ?? ((input: CreatePullRequestInput) => createPullRequest(input));

        const results: SandboxPullRequestResult[] = [];
        const repos: SandboxRepo[] = [];
        for (const repo of record.repos) {
            if (repo.readOnly) { repos.push(repo); continue; }
            const { result, pullRequest } = await this.openPullRequest(repo, { title, body, draft: request.draft === true }, createPr);
            results.push(result);
            repos.push(pullRequest ? { ...repo, pullRequest } : repo);
        }
        const updated: SandboxInfo = { ...record, repos, updatedAt: this.now() };
        this.save(updated);
        return { sandbox: await this.withChats(updated), results };
    }

    /**
     * Bring a local sandbox's work into the project's own folders: per writable
     * repo with commits, fetch the sandbox branch into the folder given for it
     * (keyed by repo name) and squash or merge it into the folder's current
     * branch. A dirty folder or sandbox is left alone; a conflict is undone,
     * so the folder ends exactly as it was.
     */
    async applyToFolders(
        id: string,
        folders: Map<string, { name: string; path: string }>,
        options: { mode?: 'squash' | 'merge' } = {},
    ): Promise<SandboxApplyResult[]> {
        const record = this.records.get(RECORDS_KEY, id);
        if (!record || record.status === 'removed') {throw new SandboxError(404, `Sandbox "${id}" not found`);}
        if (!record.local) {throw new SandboxError(400, 'Only sandboxes on this computer can be applied to its folders');}
        if (record.status !== 'ready') {throw new SandboxError(409, 'The sandbox is not ready');}
        const running = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, status: [...RUNNING_STATUSES], exclude: ['conversation'] });
        if (running.length > 0) {throw new SandboxError(409, 'A chat in this sandbox is still running');}

        const results: SandboxApplyResult[] = [];
        for (const repo of record.repos) {
            if (repo.readOnly) {continue;}
            const folder = folders.get(repo.name);
            results.push(await this.applyRepo(repo, record, folder, options.mode === 'merge' ? 'merge' : 'squash'));
        }
        return results;
    }

    /**
     * Remove sandboxes with no chat activity for `idleDays` days. Kept: those
     * with a chat still running, uncommitted changes, or commits that are in no
     * pull request. Returns the removed ids. With hosting off, only local
     * sandboxes are swept.
     */
    async sweepIdle(idleDays: number): Promise<string[]> {
        if (!(idleDays > 0)) {return [];}
        const hosting = this.options.isEnabled();
        const cutoff = Date.parse(this.now()) - idleDays * 24 * 60 * 60 * 1000;
        const removed: string[] = [];
        for (const record of this.activeRecords()) {
            if (!hosting && !record.local) {continue;}
            if (this.pending.has(record.id) || record.status === 'preparing') {continue;}
            if (await this.lastActivity(record) > cutoff) {continue;}
            if (record.status === 'ready' && await this.hasUnsavedWork(record)) {continue;}
            try {
                await this.remove(record.id, { force: true });
                removed.push(record.id);
            } catch {
                // A chat started meanwhile, or Git refused: try again next sweep.
            }
        }
        return removed;
    }

    // ------------------------------------------------------------------

    private async openPullRequest(
        repo: SandboxRepo,
        options: { title: string; body?: string; draft: boolean },
        createPr: (input: CreatePullRequestInput) => Promise<CreatePullRequestResult>,
    ): Promise<{ result: SandboxPullRequestResult; pullRequest?: { url: string; id: number } }> {
        try {
            if (await this.isDirty(repo)) {return { result: { name: repo.name, outcome: 'uncommitted' } };}
            if (!(await this.hasCommits(repo))) {return { result: { name: repo.name, outcome: 'no-changes' } };}
            const pr = await createPr({
                repoRoot: repo.path,
                title: options.title,
                ...(options.body ? { body: options.body } : {}),
                ...(repo.baseRef ? { base: repo.baseRef } : {}),
                draft: options.draft,
            });
            return {
                result: { name: repo.name, outcome: pr.existing ? 'existing' : 'created', url: pr.url },
                pullRequest: { url: pr.url, id: pr.id },
            };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { result: { name: repo.name, outcome: 'failed', error: message.slice(0, 2000) } };
        }
    }

    private async applyRepo(
        repo: SandboxRepo,
        record: SandboxInfo,
        folder: { name: string; path: string } | undefined,
        mode: 'squash' | 'merge',
    ): Promise<SandboxApplyResult> {
        const base: SandboxApplyResult = { name: repo.name, outcome: 'failed', ...(folder ? { folder: folder.name } : {}) };
        try {
            if (await this.isDirty(repo)) {return { ...base, outcome: 'uncommitted' };}
            if (!(await this.hasCommits(repo))) {return { ...base, outcome: 'no-changes' };}
            if (!folder) {return { ...base, outcome: 'no-folder' };}
            if ((await this.git(['status', '--porcelain'], folder.path)).trim()) {return { ...base, outcome: 'folder-dirty' };}
            await this.git(['fetch', '--no-tags', repo.path, record.branch], folder.path);
            const merge = mode === 'squash'
                ? ['merge', '--squash', 'FETCH_HEAD']
                : ['merge', '--no-ff', '-m', `Merge ${record.branch}: ${record.title}`, 'FETCH_HEAD'];
            try {
                await this.git(merge, folder.path);
                if (mode === 'squash') {await this.git(['commit', '-m', record.title], folder.path);}
            } catch (error) {
                const conflicted = (await this.git(['diff', '--name-only', '--diff-filter=U'], folder.path).catch(() => '')).trim().length > 0;
                // Undo whatever the merge left (index, working tree, MERGE_HEAD); the folder was clean.
                await this.git(['reset', '--merge'], folder.path).catch(() => undefined);
                if (conflicted) {return { ...base, outcome: 'conflict' };}
                const message = error instanceof Error ? error.message : String(error);
                return { ...base, error: message.slice(0, 2000) };
            }
            return { ...base, outcome: 'applied', commit: (await this.git(['rev-parse', 'HEAD'], folder.path)).trim() };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { ...base, error: message.slice(0, 2000) };
        }
    }

    private async isDirty(repo: SandboxRepo): Promise<boolean> {
        return (await this.git(['status', '--porcelain'], repo.path)).trim().length > 0;
    }

    private async hasCommits(repo: SandboxRepo): Promise<boolean> {
        if (!repo.baseSha) {return false;}
        const count = (await this.git(['rev-list', '--count', `${repo.baseSha}..HEAD`], repo.path)).trim();
        return Number(count) > 0;
    }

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

    /** Latest of the record's own update and its chats' start/end times (ms). */
    private async lastActivity(record: SandboxInfo): Promise<number> {
        let latest = Date.parse(record.updatedAt) || 0;
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] })
            .catch(() => []);
        for (const proc of processes) {
            if ((RUNNING_STATUSES as readonly string[]).includes(proc.status)) {return Number.POSITIVE_INFINITY;}
            for (const time of [proc.startTime, proc.endTime]) {
                const t = time ? new Date(time).getTime() : 0;
                if (Number.isFinite(t) && t > latest) {latest = t;}
            }
        }
        return latest;
    }

    /** Hosting must be on, except for a local sandbox. */
    private assertEnabled(record?: SandboxInfo): void {
        if (record?.local) {return;}
        if (!this.options.isEnabled()) {throw new SandboxError(403, 'This server does not host sandboxes (Admin > Sandboxes > Host sandboxes for other servers is off)');}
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
                const ref = parseWorktreeExecutionRequest({ enabled: true, baseRef: repo.baseRef });
                if (!ref.ok) {throw new SandboxError(400, `repos[${index}]: ${ref.error.replace('worktree.', '')}`);}
                baseRef = ref.value?.baseRef;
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

    private reservedBytes = 0;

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
        for (const record of this.activeRecords()) {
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
            await this.options.store.registerWorkspace({
                id: sandbox.workspaceId,
                name: sandbox.title,
                rootPath: sandbox.rootPath,
                virtual: true,
            });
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
        const clone = clonePath(location, { ok: true, value: parsed });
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

    private activeRecords(): SandboxInfo[] {
        return this.records.list(RECORDS_KEY).filter(record => record.status !== 'removed');
    }

    private save(record: SandboxInfo): void {
        this.records.put(RECORDS_KEY, record.id, record);
    }

    private async withChats(record: SandboxInfo): Promise<SandboxInfo> {
        if (record.status !== 'ready') {return record;}
        const processes = await this.options.store.getAllProcesses({ workspaceId: record.workspaceId, exclude: ['conversation', 'toolCalls'] })
            .catch(() => []);
        const chats: SandboxChat[] = processes.map(proc => toSandboxChat(proc));
        return { ...record, chats };
    }
}

/** A sandbox chat as listings show it: enough for a thread row and its stage. */
export function toSandboxChat(proc: AIProcess): SandboxChat {
    const activity = proc.lastEventAt ?? proc.startTime;
    const asked = Array.isArray(proc.pendingAskUser) ? proc.pendingAskUser.length : 0;
    return {
        processId: proc.id,
        ...(proc.customTitle || proc.title ? { title: proc.customTitle || proc.title } : {}),
        status: proc.status,
        ...(proc.promptPreview ? { promptPreview: proc.promptPreview } : {}),
        ...(proc.parentProcessId ? { parentProcessId: proc.parentProcessId } : {}),
        ...(activity ? { activityAt: activity instanceof Date ? activity.toISOString() : String(activity) } : {}),
        ...(asked > 0 ? { pendingAskUserCount: asked } : {}),
    };
}

/** Shared bare clone of a URL under a sandbox location: `<location>/repos/<host>/<path>.git`. */
function clonePath(location: string, parsed: ReturnType<typeof parseSandboxRepoUrl>): string {
    if (!parsed.ok) {throw new Error(parsed.error);}
    const segments = [...parsed.value.segments];
    segments[segments.length - 1] = `${segments[segments.length - 1]}.git`;
    return path.join(location, 'repos', parsed.value.host, ...segments);
}

function sanitizeOrigin(origin: NonNullable<CreateSandboxRequest['origin']>): SandboxInfo['origin'] {
    const clean = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 200) : '';
    const server = clean(origin.server);
    const project = clean(origin.project);
    if (!server) {throw new SandboxError(400, 'origin.server is required when origin is given');}
    const instructions = typeof origin.instructions === 'string' && origin.instructions.trim()
        ? origin.instructions.slice(0, PROJECT_INSTRUCTIONS_MAX_LENGTH) : '';
    return { server, ...(project ? { project } : {}), ...(instructions ? { instructions } : {}) };
}

/** A sandbox's stored record by its hidden workspace id, without its chats. */
export function readSandboxRecordByWorkspace(store: ProcessStore, workspaceId: string): SandboxInfo | undefined {
    if (!isSandboxWorkspaceId(workspaceId)) {return undefined;}
    try {
        return new DocumentCollection<SandboxInfo>(store.getDatabase(), COLLECTION)
            .get(RECORDS_KEY, workspaceId.slice(SANDBOX_WORKSPACE_PREFIX.length));
    } catch {
        return undefined;
    }
}

function originKey(record: SandboxInfo): string | undefined {
    if (!record.origin) {return undefined;}
    return record.origin.project ? `${record.origin.server}:${record.origin.project}` : record.origin.server;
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
