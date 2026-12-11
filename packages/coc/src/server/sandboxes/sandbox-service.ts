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
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execGitAsync, type ProcessStore } from '@plusplusoneplusplus/forge';
import type {
    CreateSandboxRequest,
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

/** Runs git with `-C cwd`. `network` marks clone/fetch, which get no timeout and no prompts. */
export type SandboxGitRunner = (args: string[], cwd: string, opts?: { network?: boolean }) => Promise<string>;

export interface SandboxServiceOptions {
    dataDir: string;
    store: ProcessStore;
    isEnabled: () => boolean;
    maxSandboxes: () => number;
    /** `sandboxes.location` setting; empty means `<dataDir>/sandboxes`. Read for each new sandbox. */
    location?: () => string | undefined;
    git?: SandboxGitRunner;
    now?: () => string;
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

export const SANDBOX_WORKSPACE_PREFIX = 'sandbox-';

const defaultGit: SandboxGitRunner = (args, cwd, opts) => execGitAsync(args, cwd, opts?.network
    ? { timeout: 0, env: { GIT_TERMINAL_PROMPT: '0' } }
    : undefined);

export function isSandboxWorkspaceId(workspaceId: string): boolean {
    return workspaceId.startsWith(SANDBOX_WORKSPACE_PREFIX);
}

interface PlannedRepo {
    parsed: ParsedRepoUrl;
    name: string;
    baseRef?: string;
    readOnly: boolean;
}

export class SandboxService {
    private readonly records: DocumentCollection<SandboxInfo>;
    private readonly git: SandboxGitRunner;
    private readonly now: () => string;
    /** Serializes clone/fetch per shared clone folder. */
    private readonly cloneLocks = new Map<string, Promise<unknown>>();
    /** Background preparations, for tests and shutdown. */
    private readonly pending = new Map<string, Promise<void>>();

    constructor(private readonly options: SandboxServiceOptions) {
        this.records = new DocumentCollection<SandboxInfo>(options.store.getDatabase(), COLLECTION);
        this.git = options.git ?? defaultGit;
        this.now = options.now ?? (() => new Date().toISOString());
    }

    /** Folder new sandboxes and shared clones go in. */
    get sandboxesDir(): string {
        return resolveSandboxLocation(this.options.dataDir, this.options.location?.());
    }

    capabilities(): SandboxCapabilities {
        return {
            enabled: this.options.isEnabled(),
            maxSandboxes: this.options.maxSandboxes(),
            activeSandboxes: this.activeRecords().length,
        };
    }

    /** Validate, record and start preparing a sandbox. Resolves once the record exists. */
    async create(request: CreateSandboxRequest): Promise<SandboxInfo> {
        this.assertEnabled();
        const planned = this.planRepos(request);
        if (this.activeRecords().length >= this.options.maxSandboxes()) {
            throw new SandboxError(429, `This server already has ${this.options.maxSandboxes()} sandboxes; discard one first`);
        }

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
        this.assertEnabled();
        const record = this.records.get(RECORDS_KEY, id);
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
            await this.git(['worktree', 'remove', '--force', repo.path], clone);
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

    // ------------------------------------------------------------------

    private assertEnabled(): void {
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
            return { parsed: parsed.value, name, baseRef, readOnly: repo.readOnly === true };
        });
    }

    private async prepare(sandbox: SandboxInfo, planned: PlannedRepo[]): Promise<void> {
        try {
            await fs.promises.mkdir(sandbox.rootPath, { recursive: true });
            const repos: SandboxRepo[] = [];
            for (const [index, repo] of planned.entries()) {
                const clone = await this.ensureClone(path.dirname(sandbox.rootPath), repo.parsed);
                const baseSha = await this.resolveBase(clone, repo.baseRef);
                const target = sandbox.repos[index].path;
                const args = repo.readOnly
                    ? ['worktree', 'add', '--detach', target, baseSha]
                    : ['worktree', 'add', '-b', sandbox.branch, target, baseSha];
                await this.git(args, clone);
                repos.push({ ...sandbox.repos[index], baseSha });
            }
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
        const chats: SandboxChat[] = processes.map(proc => ({
            processId: proc.id,
            ...(proc.title ? { title: proc.title } : {}),
            status: proc.status,
        }));
        return { ...record, chats };
    }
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
    return { server, ...(project ? { project } : {}) };
}

function originKey(record: SandboxInfo): string | undefined {
    if (!record.origin) {return undefined;}
    return record.origin.project ? `${record.origin.server}:${record.origin.project}` : record.origin.server;
}
