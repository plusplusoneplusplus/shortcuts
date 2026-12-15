import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { AccountNotSignedInError, githubCredentialFor, type GitHubCredential } from '../accounts/accounts-service';
import type { WorkItemSyncProviderStatus } from '@plusplusoneplusplus/coc-shared/coc';
import {
    buildGitHubWorkItemIssueUpdate,
    buildGitHubWorkItemLabels,
    buildGitHubWorkItemSyncMetadata,
    githubIssueContentRevision,
    parseGitHubWorkItemIssue,
    upsertGitHubWorkItemSyncMetadataBlock,
    type GitHubIssueLabel,
    type GitHubWorkItemIssueSnapshot,
    type ParsedGitHubWorkItemIssue,
} from './work-item-sync-github-issue';
import {
    resolveGitHubWorkItemSyncRepo,
    type GitHubWorkItemSyncRepo,
} from './work-item-sync-github-repo';
import type {
    WorkItem,
    WorkItemIndexEntry,
    WorkItemStore,
    WorkItemSyncParentReference,
    WorkItemSyncRemoteIdentity,
    WorkItemStatus,
    WorkItemType,
} from './types';
import {
    getEffectiveType,
    isValidParentChildTypes,
} from './types';
import { mapGitHubStateToWorkItemStatus, mapWorkItemStatusToGitHubState } from './work-item-sync-github-mapping';
import {
    WORK_ITEM_SYNC_MAX_ITEMS,
    type WorkItemSyncProviderAdapter,
    type WorkItemSyncProviderContext,
} from './work-item-sync-provider';

export type AvailableGitHubWorkItemSyncRepo = Extract<GitHubWorkItemSyncRepo, { available: true }>;
type UnavailableGitHubWorkItemSyncRepo = Exclude<GitHubWorkItemSyncRepo, AvailableGitHubWorkItemSyncRepo>;

export interface GitHubWorkItemIssueCreateInput {
    title: string;
    body: string;
    labels: string[];
}

export interface GitHubWorkItemIssueUpdateInput extends GitHubWorkItemIssueCreateInput {
    state: 'open' | 'closed';
}

export interface GitHubWorkItemIssue extends GitHubWorkItemIssueSnapshot {
    number: number;
    title: string;
}

export interface GitHubWorkItemIssueListFilters {
    labels?: string[];
    q?: string;
    limit?: number;
}

export interface GitHubWorkItemIssueTransport {
    getRepository(repo: AvailableGitHubWorkItemSyncRepo): Promise<void>;
    listIssues(repo: AvailableGitHubWorkItemSyncRepo, filters?: GitHubWorkItemIssueListFilters): Promise<GitHubWorkItemIssue[]>;
    getIssue(repo: AvailableGitHubWorkItemSyncRepo, issueNumber: number): Promise<GitHubWorkItemIssue | undefined>;
    createIssue(repo: AvailableGitHubWorkItemSyncRepo, input: GitHubWorkItemIssueCreateInput): Promise<GitHubWorkItemIssue>;
    updateIssue(repo: AvailableGitHubWorkItemSyncRepo, issueNumber: number, input: GitHubWorkItemIssueUpdateInput): Promise<GitHubWorkItemIssue>;
    setIssueParent?(repo: AvailableGitHubWorkItemSyncRepo, issueNumber: number, parent: WorkItemSyncParentReference): Promise<void>;
}

export interface CreateGitHubWorkItemSyncProviderOptions {
    transport?: GitHubWorkItemIssueTransport;
    /** Server data directory, for the default transport's connected accounts. */
    dataDir?: string;
}

/**
 * The token for a sync repo: the connected account named by `login`, else the
 * account the resolver picks for `url`. `undefined` when none is connected.
 */
export type GitHubCredentialReader = (repo: { host: string; login?: string; url: string }) => Promise<GitHubCredential | undefined>;

export interface AccountsGitHubWorkItemIssueTransportOptions {
    /** Server data directory (connected accounts). Defaults to `~/.coc`. */
    dataDir?: string;
    request?: typeof fetch;
    readCredential?: GitHubCredentialReader;
}

interface GitHubRestIssue {
    id?: number | string;
    node_id?: string;
    number?: number;
    title?: string;
    state?: string;
    html_url?: string;
    url?: string;
    labels?: GitHubIssueLabel[];
    body?: string | null;
    updated_at?: string;
    pull_request?: unknown;
}

/**
 * Surfaced when a GitHub→local pull kept an unpushed local edit instead of
 * applying the conflicting remote value, so the divergence is observable.
 */
export interface GitHubSyncWarning {
    provider: 'github';
    code: 'local-edits-preserved';
    workItemId: string;
    issueNumber?: number;
    /** GitHub-owned fields whose local edits were kept over a conflicting remote change. */
    fields: string[];
    message: string;
}

export interface ImportGitHubEpicTreeResult {
    root: WorkItem;
    items: WorkItem[];
    created: number;
    updated: number;
    deleted: number;
    deletedItemIds: string[];
    /**
     * Conflicts where a locally-dirty/unpushed field was preserved over a
     * competing remote change during this pull. Empty when nothing conflicted.
     */
    warnings: GitHubSyncWarning[];
}

export interface ImportGitHubEpicTreeOptions {
    pruneMissing?: boolean;
    /**
     * When true, do not create new local mirrors for closed GitHub issues that
     * have no existing local item. Used by the pull poller so that deleting a
     * closed work item locally is durable and is not undone on the next sync.
     * The Epic root and any issue that still has a local mirror are unaffected.
     */
    skipClosedWithoutLocal?: boolean;
}

export interface CreateGitHubIssueForLocalChildOptions {
    repo: AvailableGitHubWorkItemSyncRepo;
    transport: GitHubWorkItemIssueTransport;
    item: WorkItem;
    parent: WorkItem;
    now?: () => string;
}

export interface CreateGitHubIssueForLocalChildResult {
    issue: GitHubWorkItemIssue;
    githubMirror: NonNullable<WorkItem['githubMirror']>;
}

export interface CreateGitHubIssueForLocalEpicRootOptions {
    repo: AvailableGitHubWorkItemSyncRepo;
    transport: GitHubWorkItemIssueTransport;
    item: WorkItem;
    now?: () => string;
}

export interface UpdateGitHubIssueForLocalMirrorOptions {
    repo: AvailableGitHubWorkItemSyncRepo;
    transport: GitHubWorkItemIssueTransport;
    item: WorkItem;
    issueNumber: number;
    /** Current remote issue snapshot, used to preserve non-CoC labels and prose. */
    existingIssue?: GitHubWorkItemIssue;
    /**
     * Provider-native parent reference to encode in the issue metadata.
     * `null` clears the parent (root Epic), `undefined` derives it from the item's parentId.
     */
    parent?: WorkItemSyncParentReference | null;
    now?: () => string;
}

export interface UpdateGitHubIssueForLocalMirrorResult {
    issue: GitHubWorkItemIssue;
    githubMirror: NonNullable<WorkItem['githubMirror']>;
}

export interface ConvertGitHubEpicTreeTrackerResult {
    root: WorkItem;
    items: WorkItem[];
    remoteCreated: number;
    localUpdated: number;
}

function repoApiPath(repo: AvailableGitHubWorkItemSyncRepo, suffix = ''): string {
    return `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}${suffix}`;
}

function isNotFoundError(error: unknown): boolean {
    return error instanceof GitHubWorkItemSyncError && error.status === 404;
}

export class GitHubWorkItemSyncError extends Error {
    constructor(message: string, readonly status?: number) {
        super(message);
        this.name = 'GitHubWorkItemSyncError';
    }
}

export function githubWorkItemSyncErrorMessage(error: unknown): string {
    return error instanceof GitHubWorkItemSyncError
        ? error.message
        : 'GitHub sync failed. Check the connected GitHub account and repository access on the owning server.';
}

function normalizeRestIssue(issue: GitHubRestIssue): GitHubWorkItemIssue | undefined {
    if (issue.pull_request !== undefined) return undefined;
    if (typeof issue.number !== 'number' || !Number.isInteger(issue.number) || issue.number <= 0) return undefined;
    const title = issue.title?.trim();
    if (!title) return undefined;
    return {
        id: issue.node_id ?? issue.id,
        number: issue.number,
        title,
        state: issue.state,
        htmlUrl: issue.html_url,
        url: issue.url,
        labels: issue.labels,
        body: issue.body,
        updatedAt: issue.updated_at,
    };
}

function matchesTextFilter(issue: GitHubWorkItemIssue, q: string | undefined): boolean {
    const needle = q?.trim().toLowerCase();
    if (!needle) return true;
    return [
        issue.title,
        issue.body ?? '',
        String(issue.number),
    ].some(value => value.toLowerCase().includes(needle));
}

/** GitHub Issues over REST with the server's connected GitHub accounts. */
export class AccountsGitHubWorkItemIssueTransport implements GitHubWorkItemIssueTransport {
    private readonly request: typeof fetch;
    private readonly readCredential: GitHubCredentialReader;

    constructor(options: AccountsGitHubWorkItemIssueTransportOptions = {}) {
        const dataDir = options.dataDir ?? path.join(os.homedir(), '.coc');
        this.request = options.request ?? fetch;
        this.readCredential = options.readCredential
            ?? (repo => githubCredentialFor(dataDir, repo.host, { remoteUrl: repo.url }, repo.login));
    }

    async getRepository(repo: AvailableGitHubWorkItemSyncRepo): Promise<void> {
        await this.githubJson(repo, repoApiPath(repo));
    }

    async listIssues(repo: AvailableGitHubWorkItemSyncRepo, filters: GitHubWorkItemIssueListFilters = {}): Promise<GitHubWorkItemIssue[]> {
        const limit = Math.max(1, Math.min(filters.limit ?? WORK_ITEM_SYNC_MAX_ITEMS, WORK_ITEM_SYNC_MAX_ITEMS));
        const labels = filters.labels?.map(label => label.trim()).filter(Boolean);
        const result: GitHubWorkItemIssue[] = [];
        let page = 1;

        while (result.length < limit) {
            const query = new URLSearchParams({ state: 'all', per_page: '100', page: String(page) });
            if (labels?.length) query.set('labels', labels.join(','));
            const rawIssues = await this.githubJson<GitHubRestIssue[]>(repo, `${repoApiPath(repo, '/issues')}?${query}`);
            const normalized = rawIssues
                .map(normalizeRestIssue)
                .filter((issue): issue is GitHubWorkItemIssue => issue !== undefined)
                .filter(issue => matchesTextFilter(issue, filters.q));
            result.push(...normalized.slice(0, limit - result.length));
            if (rawIssues.length < 100) break;
            page++;
        }

        return result;
    }

    async getIssue(repo: AvailableGitHubWorkItemSyncRepo, issueNumber: number): Promise<GitHubWorkItemIssue | undefined> {
        try {
            return normalizeRestIssue(await this.githubJson<GitHubRestIssue>(repo, repoApiPath(repo, `/issues/${issueNumber}`)));
        } catch (error) {
            if (isNotFoundError(error)) return undefined;
            throw error;
        }
    }

    async createIssue(repo: AvailableGitHubWorkItemSyncRepo, input: GitHubWorkItemIssueCreateInput): Promise<GitHubWorkItemIssue> {
        const issue = normalizeRestIssue(await this.githubJson<GitHubRestIssue>(repo, repoApiPath(repo, '/issues'), 'POST', input));
        if (!issue) throw new Error(`GitHub API for ${repo.owner}/${repo.repo} did not return a created issue.`);
        return issue;
    }

    async updateIssue(repo: AvailableGitHubWorkItemSyncRepo, issueNumber: number, input: GitHubWorkItemIssueUpdateInput): Promise<GitHubWorkItemIssue> {
        const issue = normalizeRestIssue(await this.githubJson<GitHubRestIssue>(repo, repoApiPath(repo, `/issues/${issueNumber}`), 'PATCH', input));
        if (!issue) throw new Error(`GitHub API for ${repo.owner}/${repo.repo} did not return an updated issue.`);
        return issue;
    }

    private async githubJson<T>(
        repo: AvailableGitHubWorkItemSyncRepo,
        path: string,
        method = 'GET',
        body?: GitHubWorkItemIssueCreateInput | GitHubWorkItemIssueUpdateInput,
    ): Promise<T> {
        const host = new URL(repo.url).hostname.toLowerCase();
        const login = repo.login;
        if (login !== undefined && !/^[A-Za-z0-9_-]+$/.test(login)) {
            throw new GitHubWorkItemSyncError(
                "workItems.sync.github.login must be a GitHub login (letters, digits, underscores or hyphens; no whitespace), or unset to use the repo's connected account.",
            );
        }
        const signal = AbortSignal.timeout(30_000);
        let credential: GitHubCredential | undefined;
        try {
            credential = await this.readCredential({ host, login, url: repo.url });
        } catch (error) {
            throw new GitHubWorkItemSyncError(error instanceof AccountNotSignedInError
                ? error.message
                : 'GitHub sync could not read the connected account on the owning server.');
        }
        if (!credential) {
            throw new GitHubWorkItemSyncError(`No GitHub account is connected for ${host} on the owning server. Connect one under Settings > Accounts.`);
        }
        if (credential.host.toLowerCase() !== host || (login && credential.login?.toLowerCase() !== login.toLowerCase())
            || !credential.token || /[\s\x00-\x1f\x7f]/.test(credential.token)) {
            throw new GitHubWorkItemSyncError('GitHub sync received an invalid or mismatched credential for the selected host/account.');
        }
        let response: Response;
        try {
            response = await this.request(`https://${host === 'github.com' ? 'api.github.com' : `${host}/api/v3`}/${path}`, {
                method,
                headers: {
                    Authorization: `Bearer ${credential.token}`,
                    Accept: 'application/vnd.github+json',
                    'Content-Type': 'application/json',
                    'X-GitHub-Api-Version': '2022-11-28',
                    'User-Agent': 'coc-work-item-sync',
                },
                body: body === undefined ? undefined : JSON.stringify(body),
                redirect: 'error',
                signal,
            });
        } catch {
            throw new GitHubWorkItemSyncError('GitHub sync request failed or timed out. Check connectivity to the selected GitHub host on the owning server.');
        }
        if (!response.ok) {
            throw new GitHubWorkItemSyncError(
                `GitHub sync API request failed (HTTP ${response.status}). Check the selected account's repository permissions, token scopes, SSO authorization and rate limits.`,
                response.status,
            );
        }
        try {
            return await response.json() as T;
        } catch {
            throw new GitHubWorkItemSyncError('GitHub sync API returned invalid JSON.');
        }
    }
}

function unavailableRepoStatus(repo: UnavailableGitHubWorkItemSyncRepo): WorkItemSyncProviderStatus {
    const messageByReason: Record<UnavailableGitHubWorkItemSyncRepo['reason'], string> = {
        'incomplete-preference': 'GitHub sync owner/repo preference must include both owner and repo.',
        'invalid-host': 'GitHub sync host must be a hostname without a scheme, path or port.',
        'missing-workspace': 'GitHub sync could not resolve the current workspace.',
        'missing-origin': 'GitHub sync could not find a git origin remote for this workspace.',
        'non-github-origin': 'GitHub sync requires a GitHub origin remote or workspace owner/repo override.',
    };
    return {
        provider: 'github',
        available: false,
        reason: repo.reason,
        message: messageByReason[repo.reason],
        auth: {
            mode: 'external',
            authenticated: false,
            message: 'Connect a GitHub account under Settings > Accounts on the owning server.',
        },
    };
}

function availableRepoStatus(repo: AvailableGitHubWorkItemSyncRepo): WorkItemSyncProviderStatus {
    return {
        provider: 'github',
        available: true,
        repository: {
            provider: 'github',
            owner: repo.owner,
            repo: repo.repo,
            url: repo.url,
            source: repo.source,
        },
        auth: {
            mode: 'external',
            authenticated: true,
            message: "GitHub sync uses the owning server's connected GitHub account for this repo.",
        },
    };
}

function authUnavailableStatus(repo: AvailableGitHubWorkItemSyncRepo, error: unknown): WorkItemSyncProviderStatus {
    return {
        provider: 'github',
        available: false,
        reason: 'auth-unavailable',
        message: githubWorkItemSyncErrorMessage(error),
        repository: {
            provider: 'github',
            owner: repo.owner,
            repo: repo.repo,
            url: repo.url,
            source: repo.source,
        },
        auth: {
            mode: 'external',
            authenticated: false,
            message: githubWorkItemSyncErrorMessage(error),
        },
    };
}

function resolveRepo(context: Pick<WorkItemSyncProviderContext, 'workspace' | 'preferences'>): Promise<GitHubWorkItemSyncRepo> {
    return resolveGitHubWorkItemSyncRepo({
        workspace: context.workspace,
        preferences: context.preferences,
    });
}

function remoteIdentity(repo: AvailableGitHubWorkItemSyncRepo, issue?: GitHubWorkItemIssue): WorkItemSyncRemoteIdentity {
    const remote: WorkItemSyncRemoteIdentity = {
        owner: repo.owner,
        repo: repo.repo,
    };
    const issueId = issue?.id;
    if (issueId !== undefined) remote.issueId = String(issueId);
    const issueNumber = issue?.number;
    if (issueNumber !== undefined) remote.issueNumber = issueNumber;
    const issueUrl = issue?.htmlUrl ?? issue?.url;
    if (issueUrl) remote.issueUrl = issueUrl;
    return remote;
}

function sameGithubMirror(
    mirror: WorkItem['githubMirror'] | undefined,
    issue: Pick<GitHubWorkItemIssue, 'id' | 'number' | 'htmlUrl' | 'url'>,
): boolean {
    if (!mirror) return false;
    if (mirror.issueNumber === issue.number) return true;
    if (mirror.issueId !== undefined && issue.id !== undefined && mirror.issueId === String(issue.id)) return true;
    return Boolean(mirror.issueUrl && (mirror.issueUrl === issue.htmlUrl || mirror.issueUrl === issue.url));
}

function githubMirrorForIssue(issue: GitHubWorkItemIssue, pulledAt: string): NonNullable<WorkItem['githubMirror']> {
    return {
        issueId: issue.id !== undefined ? String(issue.id) : undefined,
        issueNumber: issue.number,
        issueUrl: issue.htmlUrl ?? issue.url,
        state: issue.state,
        updatedAt: issue.updatedAt,
        lastPulledAt: pulledAt,
        lastSyncedRemoteRevision: githubIssueContentRevision(issue),
    };
}

function workItemStatusForGitHubIssue(issue: GitHubWorkItemIssue, parsed: ParsedGitHubWorkItemIssue): WorkItemStatus {
    const issueState = issue.state === 'closed' ? 'closed' : 'open';
    if (parsed.status && mapWorkItemStatusToGitHubState(parsed.status) === issueState) {
        return parsed.status;
    }
    return mapGitHubStateToWorkItemStatus(issue.state);
}

function labelsForNewGitHubMirrorIssue(item: WorkItem): string[] {
    return buildGitHubWorkItemLabels({
        workItem: { ...item, status: 'created' },
    }).filter(label => !label.toLowerCase().startsWith('coc:status:'));
}

export function parentReferenceForGitHubMirrorChild(
    parent: WorkItem,
    repo: AvailableGitHubWorkItemSyncRepo,
): WorkItemSyncParentReference {
    if (!parent.githubMirror?.issueNumber) {
        throw new Error(`Parent work item '${parent.id}' is not mirrored to GitHub.`);
    }
    return {
        workItemId: parent.id,
        issueId: parent.githubMirror.issueId,
        issueNumber: parent.githubMirror.issueNumber,
        issueUrl: parent.githubMirror.issueUrl,
        owner: repo.owner,
        repo: repo.repo,
    };
}

function bodyForNewGitHubMirrorIssue(
    item: WorkItem,
    repo: AvailableGitHubWorkItemSyncRepo,
    parent: WorkItemSyncParentReference | null | undefined,
    syncedAt: string,
    issue?: GitHubWorkItemIssue,
): string {
    const issueRemote = remoteIdentity(repo, issue);
    const metadata = buildGitHubWorkItemSyncMetadata({
        workItem: {
            id: item.id,
            type: item.type,
            status: 'created',
            parentId: item.parentId,
        },
        remote: {
            owner: repo.owner,
            repo: repo.repo,
            issueId: issueRemote.issueId,
            issueNumber: issueRemote.issueNumber,
            issueUrl: issueRemote.issueUrl,
        },
        lastSyncedAt: syncedAt,
        parent,
    });
    return upsertGitHubWorkItemSyncMetadataBlock(item.description ?? '', metadata);
}

export async function createGitHubIssueForLocalChild(
    options: CreateGitHubIssueForLocalChildOptions,
): Promise<CreateGitHubIssueForLocalChildResult> {
    const syncedAt = (options.now ?? (() => new Date().toISOString()))();
    const parent = parentReferenceForGitHubMirrorChild(options.parent, options.repo);
    const labels = labelsForNewGitHubMirrorIssue(options.item);
    const created = await options.transport.createIssue(options.repo, {
        title: options.item.title,
        body: bodyForNewGitHubMirrorIssue(options.item, options.repo, parent, syncedAt),
        labels,
    });
    const updated = await options.transport.updateIssue(options.repo, created.number, {
        title: options.item.title,
        body: bodyForNewGitHubMirrorIssue(options.item, options.repo, parent, syncedAt, created),
        labels,
        state: 'open',
    });
    return {
        issue: updated,
        githubMirror: githubMirrorForIssue(updated, syncedAt),
    };
}

export async function createGitHubIssueForLocalEpicRoot(
    options: CreateGitHubIssueForLocalEpicRootOptions,
): Promise<CreateGitHubIssueForLocalChildResult> {
    const syncedAt = (options.now ?? (() => new Date().toISOString()))();
    const labels = labelsForNewGitHubMirrorIssue(options.item);
    const created = await options.transport.createIssue(options.repo, {
        title: options.item.title,
        body: bodyForNewGitHubMirrorIssue(options.item, options.repo, null, syncedAt),
        labels,
    });
    const updated = await options.transport.updateIssue(options.repo, created.number, {
        title: options.item.title,
        body: bodyForNewGitHubMirrorIssue(options.item, options.repo, null, syncedAt, created),
        labels,
        state: 'open',
    });
    return {
        issue: updated,
        githubMirror: githubMirrorForIssue(updated, syncedAt),
    };
}

/**
 * Push provider-owned local edits of an already-mirrored item to its backing
 * GitHub issue, then return the refreshed mirror metadata. This is the GitHub
 * equivalent of {@link updateAzureBoardsWorkItemForLocalMirror}: provider-native
 * fields (title, body, status/state, priority, tags, parent) are written via the
 * existing issue update/metadata helpers so labels and the hidden
 * `coc-work-item-sync` block stay canonical.
 */
export async function updateGitHubIssueForLocalMirror(
    options: UpdateGitHubIssueForLocalMirrorOptions,
): Promise<UpdateGitHubIssueForLocalMirrorResult> {
    const syncedAt = (options.now ?? (() => new Date().toISOString()))();
    // Preserve the remote identity and non-CoC labels from the current issue, but
    // drive the body prose from the local (provider-owned) description so a CoC
    // save overwrites the backing issue body rather than retaining stale remote text.
    const existingIssueForUpdate: GitHubWorkItemIssueSnapshot | undefined = options.existingIssue
        ? { ...options.existingIssue, body: undefined }
        : undefined;
    const update = buildGitHubWorkItemIssueUpdate({
        workItem: options.item,
        remote: {
            owner: options.repo.owner,
            repo: options.repo.repo,
            issueId: options.item.githubMirror?.issueId,
            issueNumber: options.issueNumber,
            issueUrl: options.item.githubMirror?.issueUrl,
        },
        lastSyncedAt: syncedAt,
        parent: options.parent,
        existingIssue: existingIssueForUpdate,
    });
    const updated = await options.transport.updateIssue(options.repo, options.issueNumber, {
        title: options.item.title,
        body: update.body,
        labels: update.labels,
        state: mapWorkItemStatusToGitHubState(options.item.status),
    });
    return {
        issue: updated,
        githubMirror: githubMirrorForIssue(updated, syncedAt),
    };
}

function metadataParentForIssue(parsed: ParsedGitHubWorkItemIssue): WorkItemSyncParentReference | undefined {
    return parsed.metadata?.parent;
}

function parentOwnerRepoMatches(
    parent: WorkItemSyncParentReference,
    repo: AvailableGitHubWorkItemSyncRepo,
): boolean {
    return (!parent.owner || parent.owner.toLowerCase() === repo.owner.toLowerCase())
        && (!parent.repo || parent.repo.toLowerCase() === repo.repo.toLowerCase());
}

function parentReferenceTargetsIssue(
    parent: WorkItemSyncParentReference | undefined,
    repo: AvailableGitHubWorkItemSyncRepo,
    issue: GitHubWorkItemIssue,
    parsed: ParsedGitHubWorkItemIssue,
): boolean {
    if (!parent || !parentOwnerRepoMatches(parent, repo)) return false;
    if (parent.issueNumber !== undefined && parent.issueNumber === issue.number) return true;
    if (parent.issueId !== undefined && issue.id !== undefined && parent.issueId === String(issue.id)) return true;
    if (parent.issueUrl !== undefined && (parent.issueUrl === issue.htmlUrl || parent.issueUrl === issue.url)) return true;
    return Boolean(parent.workItemId && parsed.metadata?.workItemId === parent.workItemId);
}

function issueMapKey(issue: GitHubWorkItemIssue): string {
    return `number:${issue.number}`;
}

function uniqueIssues(rootIssue: GitHubWorkItemIssue, candidates: readonly GitHubWorkItemIssue[]): GitHubWorkItemIssue[] {
    const result: GitHubWorkItemIssue[] = [];
    const seen = new Set<string>();
    for (const issue of [rootIssue, ...candidates]) {
        const key = issueMapKey(issue);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(issue);
    }
    return result;
}

function collectGitHubEpicTreeIssues(
    repo: AvailableGitHubWorkItemSyncRepo,
    rootIssue: GitHubWorkItemIssue,
    candidates: readonly GitHubWorkItemIssue[],
): Array<{ issue: GitHubWorkItemIssue; parsed: ParsedGitHubWorkItemIssue }> {
    const allIssues = uniqueIssues(rootIssue, candidates);
    const parsedByNumber = new Map<number, ParsedGitHubWorkItemIssue>();
    for (const issue of allIssues) {
        parsedByNumber.set(issue.number, parseGitHubWorkItemIssue(issue));
    }

    const included = new Set<number>([rootIssue.number]);
    let changed = true;
    while (changed) {
        changed = false;
        for (const issue of allIssues) {
            if (included.has(issue.number)) continue;
            const parsed = parsedByNumber.get(issue.number)!;
            const parent = metadataParentForIssue(parsed);
            const hasIncludedParent = allIssues.some(candidate => {
                if (!included.has(candidate.number)) return false;
                return parentReferenceTargetsIssue(parent, repo, candidate, parsedByNumber.get(candidate.number)!);
            });
            if (hasIncludedParent) {
                included.add(issue.number);
                changed = true;
            }
        }
    }

    const childrenByParentNumber = new Map<number, GitHubWorkItemIssue[]>();
    for (const issue of allIssues) {
        if (!included.has(issue.number) || issue.number === rootIssue.number) continue;
        const parsed = parsedByNumber.get(issue.number)!;
        const parent = metadataParentForIssue(parsed);
        const parentIssue = allIssues.find(candidate =>
            included.has(candidate.number)
            && parentReferenceTargetsIssue(parent, repo, candidate, parsedByNumber.get(candidate.number)!),
        );
        if (!parentIssue) continue;
        const siblings = childrenByParentNumber.get(parentIssue.number) ?? [];
        siblings.push(issue);
        childrenByParentNumber.set(parentIssue.number, siblings);
    }

    const ordered: GitHubWorkItemIssue[] = [];
    const visited = new Set<number>();
    function visit(issue: GitHubWorkItemIssue): void {
        if (visited.has(issue.number)) return;
        visited.add(issue.number);
        ordered.push(issue);
        for (const child of [...(childrenByParentNumber.get(issue.number) ?? [])].sort((a, b) => a.number - b.number)) {
            visit(child);
        }
    }
    visit(rootIssue);
    return ordered.map(issue => ({ issue, parsed: parsedByNumber.get(issue.number)! }));
}

interface RemoteLocalMaps {
    byIssueNumber: Map<number, string>;
    byIssueId: Map<string, string>;
    byIssueUrl: Map<string, string>;
    byWorkItemId: Map<string, string>;
}

function emptyRemoteLocalMaps(): RemoteLocalMaps {
    return {
        byIssueNumber: new Map(),
        byIssueId: new Map(),
        byIssueUrl: new Map(),
        byWorkItemId: new Map(),
    };
}

function rememberRemoteLocal(
    maps: RemoteLocalMaps,
    issue: GitHubWorkItemIssue,
    parsed: ParsedGitHubWorkItemIssue,
    localId: string,
): void {
    maps.byIssueNumber.set(issue.number, localId);
    if (issue.id !== undefined) maps.byIssueId.set(String(issue.id), localId);
    if (issue.htmlUrl) maps.byIssueUrl.set(issue.htmlUrl, localId);
    if (issue.url) maps.byIssueUrl.set(issue.url, localId);
    if (parsed.metadata?.workItemId) maps.byWorkItemId.set(parsed.metadata.workItemId, localId);
}

function localParentIdForMetadataParent(
    parent: WorkItemSyncParentReference | undefined,
    maps: RemoteLocalMaps,
): string | undefined {
    if (!parent) return undefined;
    if (parent.workItemId && maps.byWorkItemId.has(parent.workItemId)) return maps.byWorkItemId.get(parent.workItemId);
    if (parent.issueNumber !== undefined && maps.byIssueNumber.has(parent.issueNumber)) return maps.byIssueNumber.get(parent.issueNumber);
    if (parent.issueId && maps.byIssueId.has(parent.issueId)) return maps.byIssueId.get(parent.issueId);
    if (parent.issueUrl && maps.byIssueUrl.has(parent.issueUrl)) return maps.byIssueUrl.get(parent.issueUrl);
    return undefined;
}

async function findLocalMirrorForIssue(
    context: { workspaceId: string; workItemStore: WorkItemStore },
    repo: AvailableGitHubWorkItemSyncRepo,
    entries: readonly WorkItemIndexEntry[],
    issue: GitHubWorkItemIssue,
    parsed: ParsedGitHubWorkItemIssue,
): Promise<WorkItem | undefined> {
    if (parsed.metadata?.workItemId) {
        const item = await context.workItemStore.getWorkItem(parsed.metadata.workItemId, context.workspaceId);
        if (item) return item;
    }
    const entry = entries.find(candidate => sameGithubMirror(candidate.githubMirror, issue));
    return entry ? context.workItemStore.getWorkItem(entry.id, context.workspaceId) : undefined;
}

function githubBackedTrackerForRoot(issue: GitHubWorkItemIssue, pulledAt: string): WorkItem['tracker'] {
    return {
        kind: 'github-backed',
        provider: 'github',
        github: {
            issueId: issue.id !== undefined ? String(issue.id) : undefined,
            issueNumber: issue.number,
            issueUrl: issue.htmlUrl ?? issue.url,
            lastPulledAt: pulledAt,
        },
    };
}

function mirrorTypeForIssue(
    issue: GitHubWorkItemIssue,
    rootIssue: GitHubWorkItemIssue,
    parsed: ParsedGitHubWorkItemIssue,
): WorkItemType {
    if (issue.number === rootIssue.number) return 'epic';
    return parsed.type ?? 'work-item';
}

function tagsForMirror(parsed: ParsedGitHubWorkItemIssue): string[] | undefined {
    return parsed.tags.length > 0 ? parsed.tags : undefined;
}

function collectLocalTreeEntries(
    entries: readonly WorkItemIndexEntry[],
    rootId: string,
): Array<{ entry: WorkItemIndexEntry; depth: number }> {
    const childrenByParent = new Map<string, WorkItemIndexEntry[]>();
    for (const entry of entries) {
        if (!entry.parentId) continue;
        const children = childrenByParent.get(entry.parentId) ?? [];
        children.push(entry);
        childrenByParent.set(entry.parentId, children);
    }

    const result: Array<{ entry: WorkItemIndexEntry; depth: number }> = [];
    const stack = [{ id: rootId, depth: 0 }];
    const visited = new Set<string>();
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (visited.has(current.id)) continue;
        visited.add(current.id);
        for (const child of childrenByParent.get(current.id) ?? []) {
            result.push({ entry: child, depth: current.depth + 1 });
            stack.push({ id: child.id, depth: current.depth + 1 });
        }
    }
    return result;
}

async function pruneMissingGitHubMirrorItems(
    context: { workspaceId: string; workItemStore: WorkItemStore },
    rootId: string,
    currentIssueNumbers: ReadonlySet<number>,
): Promise<{ deleted: number; deletedItemIds: string[] }> {
    const entries = (await context.workItemStore.listWorkItems({ repoId: context.workspaceId })).items;
    const descendants = collectLocalTreeEntries(entries, rootId);
    const toDelete = descendants.filter(({ entry }) =>
        entry.githubMirror?.issueNumber !== undefined &&
        !currentIssueNumbers.has(entry.githubMirror.issueNumber),
    );
    if (toDelete.length === 0) {
        return { deleted: 0, deletedItemIds: [] };
    }

    const deleteIds = new Set(toDelete.map(({ entry }) => entry.id));
    for (const { entry } of descendants) {
        if (entry.parentId && deleteIds.has(entry.parentId) && !deleteIds.has(entry.id)) {
            await context.workItemStore.updateWorkItem(entry.id, { parentId: undefined });
        }
    }

    const deletedItemIds: string[] = [];
    for (const { entry } of [...toDelete].sort((a, b) => b.depth - a.depth)) {
        if (await context.workItemStore.removeWorkItem(entry.id)) {
            deletedItemIds.push(entry.id);
        }
    }

    return { deleted: deletedItemIds.length, deletedItemIds };
}

export async function deleteGitHubEpicMirrorTree(
    context: { workspaceId: string; workItemStore: WorkItemStore },
    rootId: string,
): Promise<{ deleted: number; deletedItemIds: string[] }> {
    const entries = (await context.workItemStore.listWorkItems({ repoId: context.workspaceId })).items;
    const rootEntry = entries.find(entry => entry.id === rootId);
    if (!rootEntry) {
        return { deleted: 0, deletedItemIds: [] };
    }

    const tree = [
        { entry: rootEntry, depth: 0 },
        ...collectLocalTreeEntries(entries, rootId),
    ];
    const toDelete = tree.filter(({ entry }) =>
        entry.githubMirror?.issueNumber !== undefined
        || (entry.id === rootId && entry.tracker?.kind === 'github-backed' && entry.tracker.provider === 'github'),
    );
    if (toDelete.length === 0) {
        return { deleted: 0, deletedItemIds: [] };
    }

    const deleteIds = new Set(toDelete.map(({ entry }) => entry.id));
    for (const { entry } of tree) {
        if (entry.parentId && deleteIds.has(entry.parentId) && !deleteIds.has(entry.id)) {
            await context.workItemStore.updateWorkItem(entry.id, { parentId: undefined });
        }
    }

    const deletedItemIds: string[] = [];
    for (const { entry } of [...toDelete].sort((a, b) => b.depth - a.depth)) {
        if (await context.workItemStore.removeWorkItem(entry.id)) {
            deletedItemIds.push(entry.id);
        }
    }

    return { deleted: deletedItemIds.length, deletedItemIds };
}

export async function convertLocalEpicTreeToGitHubBacked(
    context: { workspaceId: string; workItemStore: WorkItemStore },
    repo: AvailableGitHubWorkItemSyncRepo,
    transport: GitHubWorkItemIssueTransport,
    rootId: string,
    now?: () => string,
): Promise<ConvertGitHubEpicTreeTrackerResult> {
    const convertedAt = (now ?? (() => new Date().toISOString()))();
    const entries = (await context.workItemStore.listWorkItems({ repoId: context.workspaceId })).items;
    const rootEntry = entries.find(entry => entry.id === rootId);
    if (!rootEntry) {
        throw new Error(`Work item not found: ${rootId}`);
    }
    const tree = [
        { entry: rootEntry, depth: 0 },
        ...collectLocalTreeEntries(entries, rootId),
    ].sort((a, b) => a.depth - b.depth || a.entry.createdAt.localeCompare(b.entry.createdAt));

    const convertedById = new Map<string, WorkItem>();
    const items: WorkItem[] = [];
    let remoteCreated = 0;
    let localUpdated = 0;

    for (const { entry, depth } of tree) {
        const item = await context.workItemStore.getWorkItem(entry.id, context.workspaceId);
        if (!item) {
            throw new Error(`Work item indexed but missing: ${entry.id}`);
        }

        if (depth === 0) {
            const result = await createGitHubIssueForLocalEpicRoot({
                repo,
                transport,
                item,
                now: () => convertedAt,
            });
            remoteCreated++;
            const updated = await context.workItemStore.updateWorkItem(item.id, {
                tracker: githubBackedTrackerForRoot(result.issue, convertedAt),
                githubMirror: result.githubMirror,
            });
            if (!updated) {
                throw new Error(`Work item disappeared during GitHub conversion: ${item.id}`);
            }
            localUpdated++;
            convertedById.set(updated.id, updated);
            items.push(updated);
            continue;
        }

        if (!item.parentId) {
            throw new Error(`Work item '${item.id}' is in the Epic tree but has no parent.`);
        }
        const parent = convertedById.get(item.parentId);
        if (!parent) {
            throw new Error(`Parent work item '${item.parentId}' was not converted before child '${item.id}'.`);
        }

        const result = await createGitHubIssueForLocalChild({
            repo,
            transport,
            item,
            parent,
            now: () => convertedAt,
        });
        remoteCreated++;
        const updated = await context.workItemStore.updateWorkItem(item.id, {
            tracker: undefined,
            githubMirror: result.githubMirror,
        });
        if (!updated) {
            throw new Error(`Work item disappeared during GitHub conversion: ${item.id}`);
        }
        localUpdated++;
        convertedById.set(updated.id, updated);
        items.push(updated);
    }

    const root = convertedById.get(rootId);
    if (!root) {
        throw new Error(`Root work item '${rootId}' was not converted.`);
    }

    return {
        root,
        items,
        remoteCreated,
        localUpdated,
    };
}

export async function detachGitHubEpicTreeToLocalOnly(
    context: { workspaceId: string; workItemStore: WorkItemStore },
    rootId: string,
): Promise<ConvertGitHubEpicTreeTrackerResult> {
    const entries = (await context.workItemStore.listWorkItems({ repoId: context.workspaceId })).items;
    const rootEntry = entries.find(entry => entry.id === rootId);
    if (!rootEntry) {
        throw new Error(`Work item not found: ${rootId}`);
    }
    const tree = [
        { entry: rootEntry, depth: 0 },
        ...collectLocalTreeEntries(entries, rootId),
    ].sort((a, b) => a.depth - b.depth || a.entry.createdAt.localeCompare(b.entry.createdAt));

    const items: WorkItem[] = [];
    let localUpdated = 0;

    for (const { entry, depth } of tree) {
        const updates: Partial<Omit<WorkItem, 'id' | 'repoId' | 'createdAt'>> = {
            tracker: depth === 0 ? { kind: 'local-only' } : undefined,
            githubMirror: undefined,
        };
        const updated = await context.workItemStore.updateWorkItem(entry.id, updates);
        if (!updated) {
            throw new Error(`Work item disappeared during GitHub detach: ${entry.id}`);
        }
        localUpdated++;
        items.push(updated);
    }

    const root = items.find(item => item.id === rootId);
    if (!root) {
        throw new Error(`Root work item '${rootId}' was not detached.`);
    }

    return {
        root,
        items,
        remoteCreated: 0,
        localUpdated,
    };
}

export function createGitHubWorkItemSyncProviderAdapter(options: CreateGitHubWorkItemSyncProviderOptions = {}): WorkItemSyncProviderAdapter {
    const transport = options.transport ?? new AccountsGitHubWorkItemIssueTransport({ dataDir: options.dataDir });

    return {
        provider: 'github',
        async getStatus(context) {
            const repo = await resolveRepo(context);
            if (!repo.available) return unavailableRepoStatus(repo);
            try {
                await transport.getRepository(repo);
                return availableRepoStatus(repo);
            } catch (error) {
                return authUnavailableStatus(repo, error);
            }
        },
    };
}

/**
 * GitHub-owned content fields a local user can edit between pulls. On re-pull
 * these are reconciled with a 3-way merge (base = last-synced value) so an
 * unpushed local edit survives instead of being clobbered by the remote value.
 * Structural fields (type, parentId, tracker, githubMirror) stay remote-derived
 * because they are recomputed from the issue tree on every pull.
 */
const GITHUB_MERGE_FIELDS = ['title', 'description', 'status', 'tags'] as const;
type GitHubMergeField = (typeof GITHUB_MERGE_FIELDS)[number];

interface GitHubOwnedFields {
    title: string;
    description: string;
    status: WorkItemStatus;
    tags: string[] | undefined;
}

interface GitHubOwnedFieldMergeResult {
    fields: GitHubOwnedFields;
    /** Per-field base hashes to persist as the next pull's last-synced fingerprint. */
    baseHashes: Record<string, string>;
    /** Fields where the local edit was kept over a conflicting remote change. */
    conflictFields: GitHubMergeField[];
}

function normalizeGitHubMergeTags(tags: readonly string[] | undefined): string[] {
    return [...(tags ?? [])]
        .map(tag => tag.trim())
        .filter(Boolean)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b));
}

function githubFieldFingerprint(field: GitHubMergeField, value: unknown): string {
    const normalized = field === 'tags'
        ? normalizeGitHubMergeTags(value as string[] | undefined)
        : String(value ?? '');
    return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function githubOwnedFieldHashes(fields: GitHubOwnedFields): Record<string, string> {
    const hashes: Record<string, string> = {};
    for (const field of GITHUB_MERGE_FIELDS) {
        hashes[field] = githubFieldFingerprint(field, fields[field]);
    }
    return hashes;
}

function assignGitHubOwnedField(
    target: GitHubOwnedFields,
    field: GitHubMergeField,
    source: GitHubOwnedFields,
): void {
    switch (field) {
        case 'title': target.title = source.title; break;
        case 'description': target.description = source.description; break;
        case 'status': target.status = source.status; break;
        case 'tags': target.tags = source.tags; break;
    }
}

/**
 * Three-way merge of GitHub-owned fields between an existing local mirror and an
 * incoming remote pull. A field is kept local only when it diverged from the
 * last synced value (`lastSyncedFieldHashes`); otherwise the remote value wins,
 * preserving the prior remote-authoritative behavior for clean and legacy items.
 */
function mergeGitHubOwnedFields(
    existing: WorkItem,
    remote: GitHubOwnedFields,
): GitHubOwnedFieldMergeResult {
    const base = existing.githubMirror?.lastSyncedFieldHashes;
    const local: GitHubOwnedFields = {
        title: existing.title,
        description: existing.description ?? '',
        status: existing.status,
        tags: existing.tags,
    };
    const fields: GitHubOwnedFields = { ...remote };
    const baseHashes: Record<string, string> = {};
    const conflictFields: GitHubMergeField[] = [];

    for (const field of GITHUB_MERGE_FIELDS) {
        const remoteHash = githubFieldFingerprint(field, remote[field]);
        const localHash = githubFieldFingerprint(field, local[field]);
        const baseHash = base?.[field];

        if (localHash === remoteHash) {
            // Local already equals remote (untouched, or pushed): take remote.
            baseHashes[field] = remoteHash;
            continue;
        }
        if (baseHash === undefined || localHash === baseHash) {
            // No recorded base (legacy/first pull) or local untouched since the
            // last sync: remote wins, matching the prior behavior.
            baseHashes[field] = remoteHash;
            continue;
        }
        // Local diverged from the last sync: keep the unpushed local edit so it
        // survives the pull. Hold the prior base so the field stays "dirty" and
        // keeps surviving on later pulls until it is pushed.
        assignGitHubOwnedField(fields, field, local);
        baseHashes[field] = baseHash;
        if (remoteHash !== baseHash) {
            // Remote also moved since the last sync: a genuine conflict the user
            // should know about.
            conflictFields.push(field);
        }
    }

    return { fields, baseHashes, conflictFields };
}

/**
 * Import or re-pull a GitHub-backed Epic tree into CoC's read mirror.
 *
 * The tree root is the imported GitHub issue. Descendants are discovered only
 * through hidden `coc-work-item-sync` parent metadata in issue bodies; native
 * GitHub sub-issue links are intentionally ignored for this epic-rooted mirror.
 */
export async function importGitHubEpicTreeAsWorkItems(
    context: { workspaceId: string; workItemStore: WorkItemStore },
    repo: AvailableGitHubWorkItemSyncRepo,
    rootIssue: GitHubWorkItemIssue,
    candidateIssues: readonly GitHubWorkItemIssue[],
    now?: () => string,
    options: ImportGitHubEpicTreeOptions = {},
): Promise<ImportGitHubEpicTreeResult> {
    const pulledAt = (now ?? (() => new Date().toISOString()))();
    const tree = collectGitHubEpicTreeIssues(repo, rootIssue, candidateIssues);
    const index = (await context.workItemStore.listWorkItems({ repoId: context.workspaceId })).items;
    const localByRemote = emptyRemoteLocalMaps();
    const localById = new Map<string, WorkItem>();
    const items: WorkItem[] = [];
    let created = 0;
    let updated = 0;
    const warnings: GitHubSyncWarning[] = [];

    for (const { issue, parsed } of tree) {
        const existing = await findLocalMirrorForIssue(context, repo, index, issue, parsed);
        // On re-sync (pull poller), skip recreating a local mirror for a closed
        // GitHub issue that no longer has a local item. Without this, a closed
        // issue would resurrect a work item the user deliberately deleted. The
        // root issue and any issue with an existing local mirror are unaffected,
        // and the issue stays in the prune set so existing mirrors are retained.
        if (options.skipClosedWithoutLocal
            && !existing
            && issue.state === 'closed'
            && issue.number !== rootIssue.number) {
            continue;
        }
        const type = mirrorTypeForIssue(issue, rootIssue, parsed);
        const proposedParentId = issue.number === rootIssue.number
            ? undefined
            : localParentIdForMetadataParent(metadataParentForIssue(parsed), localByRemote);
        const parent = proposedParentId
            ? localById.get(proposedParentId) ?? await context.workItemStore.getWorkItem(proposedParentId, context.workspaceId)
            : undefined;
        const parentId = parent && isValidParentChildTypes(type, getEffectiveType(parent.type))
            ? parent.id
            : undefined;
        const isRoot = issue.number === rootIssue.number;
        const desiredId = existing?.id ?? parsed.metadata?.workItemId ?? crypto.randomUUID();
        const remoteOwned: GitHubOwnedFields = {
            title: issue.title,
            description: parsed.bodyWithoutMetadata,
            status: workItemStatusForGitHubIssue(issue, parsed),
            tags: tagsForMirror(parsed),
        };
        // Re-pull keeps unpushed local edits to GitHub-owned fields via a 3-way
        // merge; a fresh mirror records the remote values as the synced base.
        const merge = existing
            ? mergeGitHubOwnedFields(existing, remoteOwned)
            : { fields: remoteOwned, baseHashes: githubOwnedFieldHashes(remoteOwned), conflictFields: [] };
        if (existing && merge.conflictFields.length > 0) {
            warnings.push({
                provider: 'github',
                code: 'local-edits-preserved',
                workItemId: existing.id,
                issueNumber: issue.number,
                fields: merge.conflictFields,
                message: `GitHub issue #${issue.number} changed remotely while local edits to `
                    + `${merge.conflictFields.join(', ')} were unpushed; the local edits were kept `
                    + 'and the remote values were not applied.',
            });
        }
        const commonFields = {
            title: merge.fields.title,
            description: merge.fields.description,
            status: merge.fields.status,
            type,
            parentId,
            tracker: isRoot ? githubBackedTrackerForRoot(issue, pulledAt) : undefined,
            githubMirror: { ...githubMirrorForIssue(issue, pulledAt), lastSyncedFieldHashes: merge.baseHashes },
            tags: merge.fields.tags,
        };

        let item: WorkItem;
        if (existing) {
            item = await context.workItemStore.updateWorkItem(existing.id, commonFields) ?? {
                ...existing,
                ...commonFields,
            };
            updated++;
        } else {
            item = {
                id: desiredId,
                repoId: context.workspaceId,
                ...commonFields,
                createdAt: pulledAt,
                updatedAt: pulledAt,
                source: 'manual',
                priority: parsed.priority,
            };
            await context.workItemStore.addWorkItem(item);
            created++;
        }

        localById.set(item.id, item);
        rememberRemoteLocal(localByRemote, issue, parsed, item.id);
        items.push(item);
    }

    const root = items.find(item => item.githubMirror?.issueNumber === rootIssue.number);
    if (!root) {
        throw new Error(`GitHub issue #${rootIssue.number} was not imported as the Epic root.`);
    }
    const pruneResult = options.pruneMissing
        ? await pruneMissingGitHubMirrorItems(
            context,
            root.id,
            new Set(tree.map(({ issue }) => issue.number)),
        )
        : { deleted: 0, deletedItemIds: [] };
    return { root, items, created, updated, warnings, ...pruneResult };
}
