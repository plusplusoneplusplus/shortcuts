/**
 * Repo-Group virtual workspace store.
 *
 * A repo group is a named virtual workspace (own root under
 * `~/.coc/repos/<groupId>/`, no git) that references a set of
 * already-registered repo workspaces. Membership is persisted as
 * `group.json` in the group root, holding member workspace IDs only —
 * member names and local paths are always resolved from the workspace
 * registry at read time, never denormalized into the file.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ProcessStore, WorkspaceInfo } from '@plusplusoneplusplus/forge';
import { admitRepoGroupWriters, withRepoGroupMutation } from './repo-group-exclusive-writer';

/** Prefix identifying repo-group workspace IDs without a registry lookup. */
export const REPO_GROUP_ID_PREFIX = 'group-';

/** Membership file name inside the group workspace root. */
export const REPO_GROUP_FILE_NAME = 'group.json';

/** Longest per-member description accepted on write. */
export const REPO_GROUP_DESCRIPTION_MAX_LENGTH = 280;

/** Longest project instructions accepted on write. */
export const PROJECT_INSTRUCTIONS_MAX_LENGTH = 16_000;

/** Shape of the persisted `group.json` membership file. */
export interface RepoGroupFile {
    /** Human-readable group name (also the workspace name). */
    name: string;
    /** Member workspace IDs — resolved against the registry at read time. */
    members: string[];
    /**
     * Optional free-form note per member, keyed by member workspace ID.
     *
     * A side map rather than richer `members` entries so files written before
     * this existed keep loading unchanged, and so a group with no descriptions
     * still serializes byte-identically to what earlier versions wrote — the
     * key is omitted entirely when empty. Descriptions are scoped to the
     * membership, so the same repo can read differently in two groups.
     */
    descriptions?: Record<string, string>;
    /** Members whose roots must be readable but not writable by provider tools. */
    readOnlyMembers?: string[];
    /**
     * Where new project chats run. Absent = in the group folder on this
     * server. Otherwise each new chat gets a fresh sandbox (a worktree set of
     * the members' repo URLs): on this server when `serverId` is `local`
     * (`LOCAL_SANDBOX_SERVER_ID`), else on that registered remote CoC server.
     */
    runOn?: RepoGroupRunOn;
    /**
     * The project's orchestrator: its one Sentinel chat that plans and starts
     * threads but cannot change anything itself (Projects look). Set by the
     * first `context.orchestrator` chat queued in the group.
     */
    orchestratorProcessId?: string;
    /**
     * When the project was first shown in the Projects look. Chats that
     * finished before it count as resolved threads there (view rule only;
     * no chat is changed). Set once.
     */
    adoptedAt?: string;
    /** Per-thread Resolve / Reopen, keyed by thread id; `at` overrides {@link adoptedAt} as that thread's cutoff. */
    threadMarks?: Record<string, RepoGroupThreadMark>;
    /**
     * Pinned sandbox threads: ISO pin time keyed by thread id, as in {@link threadMarks}.
     * Chats on this server pin on the chat itself (`AIProcess.pinnedAt`).
     */
    pinnedThreads?: Record<string, string>;
    /** How each member's fresh sandbox is prepared, keyed by member workspace ID. */
    sandboxSetup?: Record<string, RepoGroupSandboxSetup>;
    /** Dashboard icon key (e.g. `code`); absent = the default project icon. */
    icon?: string;
    /** Dashboard color key (e.g. `blue`); absent = neutral. */
    color?: string;
    /** When the project was archived (ISO time); absent = active. Archiving hides it, nothing is deleted. */
    archivedAt?: string;
    /** When the project was pinned (ISO time); absent = not pinned. Pinned projects list first, newest pin first. */
    pinnedAt?: string;
    /** Rules every chat in the project reads (orchestrator and threads, sandbox threads too). */
    instructions?: string;
    /** Project files (paths relative to the project's `files/` folder) named in every chat's context. */
    pinnedFiles?: string[];
    /** Default AI selection for the orchestrator and for threads it starts. */
    models?: RepoGroupModels;
    /** Per-project override of `chat.usageLimitAutoRetry`; absent = follow the global setting. */
    usageLimitAutoRetry?: boolean;
    /**
     * When the project was paused (ISO time); absent = running. While paused
     * its chats' queues hold every new turn; see `project-pause.ts`.
     */
    pausedAt?: string;
    /** Chats whose turn the pause stopped mid-run; Resume tells each to continue. */
    pausedChats?: string[];
    /** Notification switches that were set; a missing one keeps its default (see `project-notifications.ts`). */
    notifications?: ProjectNotificationSwitches;
    /**
     * True keeps member repos' chats in their repos. Absent: chats of a repo
     * that is in this project only belong to the project (see
     * `project-chat-ownership.ts`), and turning this on moves them back.
     */
    memberChatsInRepos?: boolean;
    /**
     * Saved environment (`environments.json`) every chat in the project uses:
     * its setup steps prepare fresh sandboxes and its variables and secrets
     * reach the agent. Absent = none.
     */
    environmentId?: string;
    /**
     * Repos added by URL (GitHub, Azure DevOps or any git URL). An entry with
     * `workspaceId` is linked to that member's checkout (the user's own clone
     * or one CoC made); without it the repo has no checkout on this computer
     * yet. `readOnly` and `note` live here only while unlinked; once linked
     * they move to {@link readOnlyMembers} and {@link descriptions}.
     */
    remoteRepos?: ProjectRemoteRepo[];
    /**
     * Files pinned from the project's repos and folders, by item: a repo's
     * identity key (`parseContextRepoUrl(url).key`, kept across linking) or
     * `ws:<workspaceId>` for a folder. Paths are relative to the checkout.
     */
    repoPins?: Record<string, string[]>;
}

/** One repo a project names by URL; see {@link RepoGroupFile.remoteRepos}. */
export interface ProjectRemoteRepo {
    url: string;
    /** Branch to check out instead of the repo's default. */
    branch?: string;
    /** Member workspace that holds this repo's checkout. */
    workspaceId?: string;
    readOnly?: boolean;
    note?: string;
}

/** A provider/model/effort pick, shaped like the dashboard composer's resolved selection. */
export interface RepoGroupModelChoice {
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    effortTier?: string;
    autoProviderRouting?: true;
}

export interface RepoGroupModels {
    orchestrator?: RepoGroupModelChoice;
    threads?: RepoGroupModelChoice;
}

const MODEL_CHOICE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/;

/** A model choice, or undefined when it picks nothing. Tolerates junk. */
export function parseModelChoice(value: unknown): RepoGroupModelChoice | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const raw = value as Record<string, unknown>;
    const pick = (key: string) => typeof raw[key] === 'string' && MODEL_CHOICE_VALUE.test(raw[key] as string) ? raw[key] as string : undefined;
    const auto = raw.autoProviderRouting === true;
    const provider = auto ? undefined : pick('provider');
    const model = auto ? undefined : pick('model');
    const reasoningEffort = auto ? undefined : pick('reasoningEffort');
    const effortTier = pick('effortTier');
    if (!auto && !provider) return undefined;
    return {
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(effortTier ? { effortTier } : {}),
        ...(auto ? { autoProviderRouting: true as const } : {}),
    };
}

function parseModels(value: unknown): RepoGroupModels | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const raw = value as Record<string, unknown>;
    const orchestrator = parseModelChoice(raw.orchestrator);
    const threads = parseModelChoice(raw.threads);
    return orchestrator || threads ? { ...(orchestrator ? { orchestrator } : {}), ...(threads ? { threads } : {}) } : undefined;
}

function parseInstructions(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.slice(0, PROJECT_INSTRUCTIONS_MAX_LENGTH) : undefined;
}

/** Icon and color keys are short lowercase slugs; the dashboard owns what they draw. */
const APPEARANCE_KEY = /^[a-z][a-z0-9-]{0,31}$/;

export function isProjectAppearanceKey(value: unknown): value is string {
    return typeof value === 'string' && APPEARANCE_KEY.test(value);
}

function parseAppearanceKey(value: unknown): string | undefined {
    return isProjectAppearanceKey(value) ? value : undefined;
}

/**
 * The fields a project's icon, color and archive state add to API responses
 * (repo-group detail and the workspace list). Named `project*` so they never
 * clash with a workspace's own hex `color`.
 */
export function projectAppearance(file: Pick<RepoGroupFile, 'icon' | 'color' | 'archivedAt'>): { projectIcon?: string; projectColor?: string; archivedAt?: string } {
    return {
        ...(file.icon ? { projectIcon: file.icon } : {}),
        ...(file.color ? { projectColor: file.color } : {}),
        ...(file.archivedAt ? { archivedAt: file.archivedAt } : {}),
    };
}

/** A project's notification switches. */
export interface ProjectNotificationSwitches {
    needsInput?: boolean;
    projectChat?: boolean;
    threads?: boolean;
}

function parseNotificationSwitches(raw: unknown): ProjectNotificationSwitches | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const r = raw as Record<string, unknown>;
    const out: ProjectNotificationSwitches = {
        ...(typeof r.needsInput === 'boolean' ? { needsInput: r.needsInput } : {}),
        ...(typeof r.projectChat === 'boolean' ? { projectChat: r.projectChat } : {}),
        ...(typeof r.threads === 'boolean' ? { threads: r.threads } : {}),
    };
    return Object.keys(out).length > 0 ? out : undefined;
}

/** Project settings fields for the single-project API responses. */
export function projectSettings(file: Pick<RepoGroupFile, 'instructions' | 'pinnedFiles' | 'models' | 'usageLimitAutoRetry' | 'memberChatsInRepos' | 'environmentId'>): Pick<RepoGroupFile, 'instructions' | 'pinnedFiles' | 'models' | 'usageLimitAutoRetry' | 'memberChatsInRepos' | 'environmentId'> {
    return {
        ...(file.instructions ? { instructions: file.instructions } : {}),
        ...(file.pinnedFiles?.length ? { pinnedFiles: file.pinnedFiles } : {}),
        ...(file.models ? { models: file.models } : {}),
        ...(typeof file.usageLimitAutoRetry === 'boolean' ? { usageLimitAutoRetry: file.usageLimitAutoRetry } : {}),
        ...(file.memberChatsInRepos ? { memberChatsInRepos: true } : {}),
        ...(file.environmentId ? { environmentId: file.environmentId } : {}),
    };
}

function parseArchivedAt(value: unknown): string | undefined {
    return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
}

export interface RepoGroupThreadMark {
    resolved: boolean;
    /** ISO time of the mark: a resolved thread with later activity shows as open again. */
    at: string;
    /**
     * ISO time a set-aside thread comes back. Until then it shows under
     * "Reminder set"; activity after `at` cancels it, and the due sweep clears it.
     */
    remindAt?: string;
}

/** See `ProjectSandboxSetup` in coc-shared. */
export interface RepoGroupSandboxSetup {
    command?: string;
    copy?: string[];
}

export interface RepoGroupRunOn {
    /** Remote server registry id, or `local` for a sandbox on this server. */
    serverId: string;
}

/** A group member resolved against the live workspace registry. */
export interface RepoGroupMember {
    workspaceId: string;
    /** True when the member cannot currently be used for context injection. */
    stale: boolean;
    /** Why the member is stale; absent for live members. */
    staleReason?: 'workspace-removed' | 'path-missing';
    /** Registry workspace name; absent when the workspace was removed. */
    name?: string;
    /** Registry absolute root path; absent when the workspace was removed. */
    rootPath?: string;
    /** This group's note about the member; absent when unset. */
    description?: string;
    /** Whether provider tools must enforce this member root as read-only. */
    readOnly: boolean;
}

/** Raised when create/update input fails shape or registry validation. */
export class RepoGroupValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RepoGroupValidationError';
    }
}

/** Well-formed repo-group workspace ID: prefix + slug charset only. */
const REPO_GROUP_ID_PATTERN = /^group-[a-z0-9][a-z0-9-]*$/;

export function isRepoGroupWorkspaceId(id: string): boolean {
    return REPO_GROUP_ID_PATTERN.test(id);
}

function groupRootPath(dataDir: string, groupId: string): string {
    return path.join(dataDir, 'repos', groupId);
}

/** Folder name, inside the group root, of the project's shared files. */
export const PROJECT_FILES_DIR_NAME = 'files';

/** Most files a project can pin. */
export const PROJECT_PINNED_FILES_MAX = 50;

/** The project's shared files folder: kept across threads, readable and writable by every chat. */
export function projectFilesRoot(dataDir: string, groupId: string): string {
    return path.join(groupRootPath(dataDir, groupId), PROJECT_FILES_DIR_NAME);
}

function groupFilePath(dataDir: string, groupId: string): string {
    return path.join(groupRootPath(dataDir, groupId), REPO_GROUP_FILE_NAME);
}

/** Longest project name accepted; longer names are refused, not cut. */
export const MAX_PROJECT_NAME_LENGTH = 100;
/** The id slug stays short: it is a folder name under the data dir. */
const MAX_SLUG_LENGTH = 48;

function slugify(name: string): string {
    const slug = name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .replace(/-{2,}/g, '-')
        .slice(0, MAX_SLUG_LENGTH)
        .replace(/-+$/, '');
    return slug || 'repo-group';
}

/**
 * Validate and normalize a member list against the workspace registry.
 * Members must reference already-registered, non-virtual repo workspaces —
 * arbitrary paths and other virtual workspaces (including groups) are
 * rejected. Duplicates are collapsed, preserving first occurrence order.
 */
async function normalizeMembers(
    store: ProcessStore,
    members: string[],
    retained: readonly string[] = [],
): Promise<string[]> {
    const registered = new Map((await store.getWorkspaces()).map(w => [w.id, w]));
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const id of members) {
        if (seen.has(id)) continue;
        seen.add(id);
        const ws = registered.get(id);
        if (!ws) {
            if (retained.includes(id)) {
                normalized.push(id);
                continue;
            }
            throw new RepoGroupValidationError(`Project member "${id}" is not a registered workspace`);
        }
        if (ws.virtual) {
            throw new RepoGroupValidationError(`Project member "${id}" is not a repo workspace`);
        }
        normalized.push(id);
    }
    return normalized;
}

/**
 * Validate a caller-supplied description map and drop anything that would be
 * dead weight in the file: empty values, and entries for workspace IDs that are
 * not members. Unknown keys are a caller mistake, so they are rejected rather
 * than silently ignored; entries that merely went stale (a member removed by
 * this same write) are pruned by {@link pruneDescriptions} instead.
 */
function normalizeDescriptions(
    descriptions: Record<string, string>,
    members: readonly string[],
): Record<string, string> {
    const memberSet = new Set(members);
    const normalized: Record<string, string> = {};
    for (const [workspaceId, value] of Object.entries(descriptions)) {
        if (typeof value !== 'string') {
            throw new RepoGroupValidationError(`Description for "${workspaceId}" must be a string`);
        }
        if (value.length > REPO_GROUP_DESCRIPTION_MAX_LENGTH) {
            throw new RepoGroupValidationError(
                `Description for "${workspaceId}" exceeds ${REPO_GROUP_DESCRIPTION_MAX_LENGTH} characters`,
            );
        }
        if (!memberSet.has(workspaceId)) {
            throw new RepoGroupValidationError(`Description key "${workspaceId}" is not a member of this project`);
        }
        const trimmed = value.trim();
        if (trimmed) normalized[workspaceId] = trimmed;
    }
    return normalized;
}

/** Keep only the descriptions whose member is still in the group. */
function pruneDescriptions(
    descriptions: Record<string, string> | undefined,
    members: readonly string[],
): Record<string, string> {
    const kept: Record<string, string> = {};
    for (const workspaceId of members) {
        const value = descriptions?.[workspaceId];
        if (value) kept[workspaceId] = value;
    }
    return kept;
}

function pruneReadOnlyMembers(
    readOnlyMembers: readonly string[] | undefined,
    members: readonly string[],
): string[] {
    const protectedIds = new Set(readOnlyMembers ?? []);
    return members.filter(workspaceId => protectedIds.has(workspaceId));
}

function applyReadOnlyPatch(
    current: readonly string[] | undefined,
    patch: Record<string, boolean>,
    members: readonly string[],
): string[] {
    const memberIds = new Set(members);
    const next = new Set(current ?? []);
    for (const [workspaceId, readOnly] of Object.entries(patch)) {
        if (typeof readOnly !== 'boolean') {
            throw new RepoGroupValidationError(`Read-only value for "${workspaceId}" must be a boolean`);
        }
        if (!memberIds.has(workspaceId)) {
            throw new RepoGroupValidationError(`Read-only key "${workspaceId}" is not a member of this project`);
        }
        if (readOnly) next.add(workspaceId);
        else next.delete(workspaceId);
    }
    return pruneReadOnlyMembers([...next], members);
}

function normalizeName(name: string): string {
    const trimmed = name.trim();
    if (!trimmed) {
        throw new RepoGroupValidationError('Project name must not be empty');
    }
    if ([...trimmed].length > MAX_PROJECT_NAME_LENGTH) {
        throw new RepoGroupValidationError(`Project name must be at most ${MAX_PROJECT_NAME_LENGTH} characters`);
    }
    return trimmed;
}

function writeGroupFile(dataDir: string, groupId: string, file: RepoGroupFile): void {
    const root = groupRootPath(dataDir, groupId);
    fs.mkdirSync(root, { recursive: true });
    const descriptions = pruneDescriptions(file.descriptions, file.members);
    const readOnlyMembers = pruneReadOnlyMembers(file.readOnlyMembers, file.members);
    const sandboxSetup = parseSandboxSetup(file.sandboxSetup, file.members);
    const remoteRepos = parseRemoteRepos(file.remoteRepos, file.members);
    const repoPins = parseRepoPins(file.repoPins);
    const payload: RepoGroupFile = {
        name: file.name,
        members: file.members,
        ...(Object.keys(descriptions).length > 0 ? { descriptions } : {}),
        ...(readOnlyMembers.length > 0 ? { readOnlyMembers } : {}),
        ...(file.runOn ? { runOn: { serverId: file.runOn.serverId } } : {}),
        ...(file.orchestratorProcessId ? { orchestratorProcessId: file.orchestratorProcessId } : {}),
        ...(file.adoptedAt ? { adoptedAt: file.adoptedAt } : {}),
        ...(file.threadMarks && Object.keys(file.threadMarks).length > 0 ? { threadMarks: file.threadMarks } : {}),
        ...(file.pinnedThreads && Object.keys(file.pinnedThreads).length > 0 ? { pinnedThreads: file.pinnedThreads } : {}),
        ...(sandboxSetup ? { sandboxSetup } : {}),
        ...(file.icon ? { icon: file.icon } : {}),
        ...(file.color ? { color: file.color } : {}),
        ...(file.archivedAt ? { archivedAt: file.archivedAt } : {}),
        ...(file.pinnedAt ? { pinnedAt: file.pinnedAt } : {}),
        ...(file.instructions ? { instructions: file.instructions } : {}),
        ...(file.pinnedFiles?.length ? { pinnedFiles: file.pinnedFiles } : {}),
        ...(file.models ? { models: file.models } : {}),
        ...(typeof file.usageLimitAutoRetry === 'boolean' ? { usageLimitAutoRetry: file.usageLimitAutoRetry } : {}),
        ...(file.pausedAt ? { pausedAt: file.pausedAt } : {}),
        ...(file.pausedAt && file.pausedChats?.length ? { pausedChats: file.pausedChats } : {}),
        ...(parseNotificationSwitches(file.notifications) ? { notifications: parseNotificationSwitches(file.notifications) } : {}),
        ...(file.memberChatsInRepos ? { memberChatsInRepos: true } : {}),
        ...(file.environmentId ? { environmentId: file.environmentId } : {}),
        ...(remoteRepos ? { remoteRepos } : {}),
        ...(repoPins ? { repoPins } : {}),
    };
    fs.writeFileSync(groupFilePath(dataDir, groupId), JSON.stringify(payload, null, 2) + '\n', 'utf-8');
}

/** Read-side tolerance: anything that is not a plain map of strings is empty. */
function parseDescriptions(value: unknown): Record<string, string> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const parsed: Record<string, string> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        if (typeof entry === 'string' && entry) parsed[key] = entry;
    }
    return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseReadOnlyMembers(value: unknown, members: readonly string[]): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const parsed = pruneReadOnlyMembers(
        value.filter((entry): entry is string => typeof entry === 'string'),
        members,
    );
    return parsed.length > 0 ? parsed : undefined;
}

/** Read-side tolerance: only thread ids with an ISO pin time are kept. */
function parsePinnedThreads(value: unknown): Record<string, string> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const parsed: Record<string, string> = {};
    for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
        if (key && typeof at === 'string' && Number.isFinite(Date.parse(at))) parsed[key] = at;
    }
    return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseThreadMarks(value: unknown): Record<string, RepoGroupThreadMark> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const parsed: Record<string, RepoGroupThreadMark> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        const mark = entry as { resolved?: unknown; at?: unknown; remindAt?: unknown } | null;
        if (mark && typeof mark.resolved === 'boolean' && typeof mark.at === 'string') {
            parsed[key] = { resolved: mark.resolved, at: mark.at, ...(typeof mark.remindAt === 'string' && !mark.resolved ? { remindAt: mark.remindAt } : {}) };
        }
    }
    return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/** One member's setup, or undefined when it sets nothing. Tolerates junk. */
export function parseSandboxSetupEntry(value: unknown): RepoGroupSandboxSetup | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const raw = value as { command?: unknown; copy?: unknown };
    const command = typeof raw.command === 'string' ? raw.command.trim().slice(0, 2000) : '';
    const copy = Array.isArray(raw.copy)
        ? [...new Set(raw.copy.filter((p): p is string => typeof p === 'string').map(p => p.trim()).filter(Boolean))].slice(0, 50)
        : [];
    if (!command && copy.length === 0) return undefined;
    return { ...(command ? { command } : {}), ...(copy.length > 0 ? { copy } : {}) };
}

function parseSandboxSetup(value: unknown, members: readonly string[]): Record<string, RepoGroupSandboxSetup> | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    const parsed: Record<string, RepoGroupSandboxSetup> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        const setup = members.includes(key) ? parseSandboxSetupEntry(entry) : undefined;
        if (setup) parsed[key] = setup;
    }
    return Object.keys(parsed).length > 0 ? parsed : undefined;
}

/** Longest branch name accepted on a remote repo. */
const BRANCH_MAX_LENGTH = 200;

/** A branch name git would accept as a ref and that cannot be read as an option. */
export function isSafeBranchName(value: string): boolean {
    return value.length <= BRANCH_MAX_LENGTH && /^[A-Za-z0-9._/-]+$/.test(value) && !value.startsWith('-')
        && !value.includes('..') && !value.startsWith('/') && !value.endsWith('/') && !value.endsWith('.lock');
}

/**
 * Remote repo entries, tolerating junk. An entry linked to a workspace that is
 * no longer a member is dropped (the member was detached), and the first entry
 * per URL wins.
 */
/**
 * True when a repo URL carries credentials: a password anywhere, or a user
 * name on http(s). Allowed: `ssh://git@host`, `git@host:path`, and Azure
 * DevOps clone URLs whose user name is the organization (`https://org@dev.azure.com/org/...`).
 */
export function repoUrlHasCredentials(url: string): boolean {
    const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@([^/?#:]*)[^/?#]*\/([^/?#]*)/i.exec(url.trim()) ?? /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/i.exec(url.trim());
    if (!m) return false;
    const [, scheme, user, host = '', first = ''] = m;
    if (user.includes(':')) return true;
    if (scheme.toLowerCase() === 'ssh') return false;
    const org = host.toLowerCase() === 'dev.azure.com' ? first : /^([^.]+)\.visualstudio\.com$/i.exec(host)?.[1];
    return !org || user.toLowerCase() !== org.toLowerCase();
}

/** Replace the user name and password in any URL inside `text` with `***`. */
export function redactUrlCredentials(text: string): string {
    return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@');
}

/**
 * A group.json saved before URLs with credentials were refused can still hold
 * them: rewrite the file without those entries, so the secret leaves the disk.
 * Everything else in the file is written back as it was.
 */
function scrubRepoUrlCredentials(filePath: string, parsed: object, rawRemoteRepos: unknown): void {
    if (!Array.isArray(rawRemoteRepos)) return;
    const hasSecret = (entry: unknown) => typeof (entry as { url?: unknown } | null)?.url === 'string'
        && repoUrlHasCredentials((entry as { url: string }).url);
    if (!rawRemoteRepos.some(hasSecret)) return;
    const kept = rawRemoteRepos.filter(entry => !hasSecret(entry));
    const next: Record<string, unknown> = { ...parsed, remoteRepos: kept };
    if (kept.length === 0) delete next.remoteRepos;
    try {
        const tmp = `${filePath}.${process.pid}.scrub`;
        fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf-8');
        fs.renameSync(tmp, filePath);
    } catch {
        // Reads still drop the entry; the next save rewrites the file.
    }
}

function parseRemoteRepos(value: unknown, members: readonly string[]): ProjectRemoteRepo[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const parsed: ProjectRemoteRepo[] = [];
    const urls = new Set<string>();
    for (const raw of value as Array<Partial<ProjectRemoteRepo> | null>) {
        const url = typeof raw?.url === 'string' ? raw.url.trim() : '';
        // A URL with credentials is never kept (it would reach git, logs and the API).
        if (!url || urls.has(url) || repoUrlHasCredentials(url)) continue;
        const workspaceId = typeof raw!.workspaceId === 'string' && raw!.workspaceId ? raw!.workspaceId : undefined;
        if (workspaceId && !members.includes(workspaceId)) continue;
        const branch = typeof raw!.branch === 'string' && isSafeBranchName(raw!.branch) ? raw!.branch : undefined;
        const note = typeof raw!.note === 'string' && raw!.note.trim() ? raw!.note.trim().slice(0, REPO_GROUP_DESCRIPTION_MAX_LENGTH) : undefined;
        urls.add(url);
        parsed.push({
            url,
            ...(branch ? { branch } : {}),
            ...(workspaceId ? { workspaceId } : {}),
            ...(!workspaceId && raw!.readOnly === true ? { readOnly: true } : {}),
            ...(!workspaceId && note ? { note } : {}),
        });
    }
    return parsed.length > 0 ? parsed : undefined;
}

/**
 * Read, change and write a project's file under the project write lock.
 * `change` returns the next file, or `undefined` to leave it alone. Returns
 * the file as written (or as read when unchanged); `undefined` when the
 * project does not exist.
 */
export async function mutateRepoGroup(
    dataDir: string,
    groupId: string,
    change: (current: RepoGroupFile) => RepoGroupFile | undefined | Promise<RepoGroupFile | undefined>,
): Promise<RepoGroupFile | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current) return undefined;
        const next = await change(current);
        if (!next) return current;
        writeGroupFile(dataDir, groupId, next);
        return readRepoGroup(dataDir, groupId);
    });
}

function parseRunOn(value: unknown): RepoGroupRunOn | undefined {
    const serverId = (value as { serverId?: unknown } | null | undefined)?.serverId;
    return typeof serverId === 'string' && serverId.trim() ? { serverId: serverId.trim() } : undefined;
}

/**
 * Read the membership file for a group. Returns `undefined` when the ID is
 * not a well-formed group ID or the file does not exist / cannot be parsed.
 */
export function readRepoGroup(
    dataDir: string,
    groupId: string,
    options: { strictMembers?: boolean } = {},
): RepoGroupFile | undefined {
    if (!isRepoGroupWorkspaceId(groupId)) return undefined;
    const filePath = groupFilePath(dataDir, groupId);
    let raw: string;
    try {
        raw = fs.readFileSync(filePath, 'utf-8');
    } catch {
        return undefined;
    }
    try {
        const parsed = JSON.parse(raw) as Partial<RepoGroupFile>;
        if (typeof parsed?.name !== 'string' || !Array.isArray(parsed.members)) return undefined;
        if (options.strictMembers && !parsed.members.every(member => typeof member === 'string')) return undefined;
        const members = parsed.members.filter((m): m is string => typeof m === 'string');
        const descriptions = parseDescriptions((parsed as { descriptions?: unknown }).descriptions);
        const readOnlyMembers = parseReadOnlyMembers(
            (parsed as { readOnlyMembers?: unknown }).readOnlyMembers,
            members,
        );
        const runOn = parseRunOn((parsed as { runOn?: unknown }).runOn);
        const orchestrator = (parsed as { orchestratorProcessId?: unknown }).orchestratorProcessId;
        const adoptedAt = (parsed as { adoptedAt?: unknown }).adoptedAt;
        const threadMarks = parseThreadMarks((parsed as { threadMarks?: unknown }).threadMarks);
        const pinnedThreads = parsePinnedThreads((parsed as { pinnedThreads?: unknown }).pinnedThreads);
        const sandboxSetup = parseSandboxSetup((parsed as { sandboxSetup?: unknown }).sandboxSetup, members);
        const icon = parseAppearanceKey(parsed.icon);
        const color = parseAppearanceKey(parsed.color);
        const archivedAt = parseArchivedAt(parsed.archivedAt);
        const pinnedAt = parseArchivedAt(parsed.pinnedAt);
        const instructions = parseInstructions(parsed.instructions);
        const pinnedFiles = parsePinnedFiles((parsed as { pinnedFiles?: unknown }).pinnedFiles);
        const models = parseModels(parsed.models);
        const rawRemoteRepos = (parsed as { remoteRepos?: unknown }).remoteRepos;
        const remoteRepos = parseRemoteRepos(rawRemoteRepos, members);
        const repoPins = parseRepoPins((parsed as { repoPins?: unknown }).repoPins);
        const pausedAt = parseArchivedAt((parsed as { pausedAt?: unknown }).pausedAt);
        const rawPausedChats = (parsed as { pausedChats?: unknown }).pausedChats;
        const pausedChats = pausedAt && Array.isArray(rawPausedChats)
            ? rawPausedChats.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [];
        scrubRepoUrlCredentials(filePath, parsed, rawRemoteRepos);
        return {
            name: parsed.name,
            members,
            ...(descriptions ? { descriptions } : {}),
            ...(readOnlyMembers ? { readOnlyMembers } : {}),
            ...(runOn ? { runOn } : {}),
            ...(typeof orchestrator === 'string' && orchestrator ? { orchestratorProcessId: orchestrator } : {}),
            ...(typeof adoptedAt === 'string' && adoptedAt ? { adoptedAt } : {}),
            ...(threadMarks ? { threadMarks } : {}),
            ...(pinnedThreads ? { pinnedThreads } : {}),
            ...(sandboxSetup ? { sandboxSetup } : {}),
            ...(icon ? { icon } : {}),
            ...(color ? { color } : {}),
            ...(archivedAt ? { archivedAt } : {}),
            ...(pinnedAt ? { pinnedAt } : {}),
            ...(instructions ? { instructions } : {}),
            ...(pinnedFiles ? { pinnedFiles } : {}),
            ...(models ? { models } : {}),
            ...(typeof parsed.usageLimitAutoRetry === 'boolean' ? { usageLimitAutoRetry: parsed.usageLimitAutoRetry } : {}),
            ...(pausedAt ? { pausedAt } : {}),
            ...(pausedChats.length ? { pausedChats } : {}),
            ...(parseNotificationSwitches(parsed.notifications) ? { notifications: parseNotificationSwitches(parsed.notifications) } : {}),
            ...(parsed.memberChatsInRepos === true ? { memberChatsInRepos: true } : {}),
            ...(isEnvironmentId(parsed.environmentId) ? { environmentId: parsed.environmentId } : {}),
            ...(remoteRepos ? { remoteRepos } : {}),
            ...(repoPins ? { repoPins } : {}),
        };
    } catch {
        return undefined;
    }
}

/**
 * Mint a unique workspace ID for a new group: `group-<slug>` with a numeric
 * suffix when the slug collides with an existing workspace or directory.
 */
async function mintGroupId(dataDir: string, store: ProcessStore, name: string): Promise<string> {
    const taken = new Set((await store.getWorkspaces()).map(w => w.id));
    const base = `${REPO_GROUP_ID_PREFIX}${slugify(name)}`;
    let candidate = base;
    for (let n = 2; taken.has(candidate) || fs.existsSync(groupRootPath(dataDir, candidate)); n++) {
        candidate = `${base}-${n}`;
    }
    return candidate;
}

/**
 * Create a repo group: validates members against the registry, persists
 * `group.json` under a fresh root at `<dataDir>/repos/<groupId>/`, and
 * registers the group as a virtual workspace.
 */
export async function createRepoGroup(
    dataDir: string,
    store: ProcessStore,
    input: {
        name: string;
        members: string[];
        descriptions?: Record<string, string>;
        readOnly?: Record<string, boolean>;
        /** Where new chats run; see {@link RepoGroupFile.runOn}. */
        runOn?: RepoGroupRunOn | null;
    },
    options: { exclusiveWriter?: boolean } = {},
): Promise<WorkspaceInfo> {
    return withRepoGroupMutation(dataDir, () => createRepoGroupUnlocked(dataDir, store, input, options));
}

async function createRepoGroupUnlocked(
    dataDir: string,
    store: ProcessStore,
    input: { name: string; members: string[]; descriptions?: Record<string, string>; readOnly?: Record<string, boolean>; runOn?: RepoGroupRunOn | null },
    options: { exclusiveWriter?: boolean },
): Promise<WorkspaceInfo> {
    const name = normalizeName(input.name);
    const members = await normalizeMembers(store, input.members);
    const descriptions = input.descriptions ? normalizeDescriptions(input.descriptions, members) : undefined;
    let readOnlyMembers = input.readOnly
        ? applyReadOnlyPatch(undefined, input.readOnly, members)
        : undefined;
    if (options.exclusiveWriter) {
        readOnlyMembers = await admitRepoGroupWriters(dataDir, store, members, readOnlyMembers ?? [], input.readOnly);
    }
    const groupId = await mintGroupId(dataDir, store, name);
    const runOn = input.runOn ? parseRunOn(input.runOn) : undefined;
    writeGroupFile(dataDir, groupId, { name, members, descriptions, readOnlyMembers, ...(runOn ? { runOn } : {}) });
    const ws: WorkspaceInfo = {
        id: groupId,
        name,
        rootPath: groupRootPath(dataDir, groupId),
        virtual: true,
    };
    await store.registerWorkspace(ws);
    return ws;
}

/**
 * Update a group's name and/or membership. Member changes are validated
 * against the registry exactly like creation. A rename also updates the
 * registered workspace name so the picker stays in sync.
 * Returns the updated file, or `undefined` when the group does not exist.
 */
/** `null` clears icon or color; `archived` and `pinned` set or clear `archivedAt` and `pinnedAt`. */
export interface RepoGroupAppearanceUpdate {
    icon?: string | null;
    color?: string | null;
    archived?: boolean;
    pinned?: boolean;
}

/** Project settings: `null` (or an empty string / empty choice) clears each. */
export interface RepoGroupSettingsUpdate {
    instructions?: string | null;
    /** Partial: only the roles named change; `null` clears that role. */
    models?: { orchestrator?: RepoGroupModelChoice | null; threads?: RepoGroupModelChoice | null };
    usageLimitAutoRetry?: boolean | null;
    memberChatsInRepos?: boolean;
    /** `null` (or empty) detaches the environment. */
    environmentId?: string | null;
    /** All three switches at once; `null` restores the defaults. */
    notifications?: ProjectNotificationSwitches | null;
}

/** Environment ids are `env_` + hex (see `environments/environment-store.ts`). */
export function isEnvironmentId(value: unknown): value is string {
    return typeof value === 'string' && /^env_[0-9a-f]{6,64}$/.test(value);
}

function checkEnvironmentId(value: string | null): string | undefined {
    if (value === null || value === '') return undefined;
    if (!isEnvironmentId(value)) throw new RepoGroupValidationError('environmentId is not a valid environment id');
    return value;
}

export async function updateRepoGroup(
    dataDir: string,
    store: ProcessStore,
    groupId: string,
    updates: {
        name?: string;
        members?: string[];
        descriptions?: Record<string, string>;
        readOnly?: Record<string, boolean>;
        /** `null` runs new chats on this server again. */
        runOn?: RepoGroupRunOn | null;
        /** Partial patch per member; `null` or an empty entry clears it. */
        sandboxSetup?: Record<string, RepoGroupSandboxSetup | null>;
    } & RepoGroupAppearanceUpdate & RepoGroupSettingsUpdate,
    options: { exclusiveWriter?: boolean } = {},
): Promise<RepoGroupFile | undefined> {
    return withRepoGroupMutation(dataDir, () => updateRepoGroupUnlocked(dataDir, store, groupId, updates, options));
}

async function updateRepoGroupUnlocked(
    dataDir: string,
    store: ProcessStore,
    groupId: string,
    updates: { name?: string; members?: string[]; descriptions?: Record<string, string>; readOnly?: Record<string, boolean>; runOn?: RepoGroupRunOn | null; sandboxSetup?: Record<string, RepoGroupSandboxSetup | null> } & RepoGroupAppearanceUpdate & RepoGroupSettingsUpdate,
    options: { exclusiveWriter?: boolean },
): Promise<RepoGroupFile | undefined> {
    const current = readRepoGroup(dataDir, groupId);
    if (!current) return undefined;
    const members = updates.members !== undefined
        ? await normalizeMembers(store, updates.members, options.exclusiveWriter ? current.members : [])
        : current.members;
    // A supplied map is a partial patch: it replaces only the keys it names,
    // and an empty string clears that member's description.
    let descriptions = pruneDescriptions(current.descriptions, members);
    if (updates.descriptions !== undefined) {
        const patch = normalizeDescriptions(updates.descriptions, members);
        for (const key of Object.keys(updates.descriptions)) delete descriptions[key];
        descriptions = { ...descriptions, ...patch };
    }
    let readOnlyMembers = updates.readOnly !== undefined
        ? applyReadOnlyPatch(current.readOnlyMembers, updates.readOnly, members)
        : pruneReadOnlyMembers(current.readOnlyMembers, members);
    if (options.exclusiveWriter) {
        readOnlyMembers = await admitRepoGroupWriters(
            dataDir, store, members, readOnlyMembers, updates.readOnly, groupId, current,
        );
    }
    const next: RepoGroupFile = {
        name: updates.name !== undefined ? normalizeName(updates.name) : current.name,
        members,
        descriptions: Object.keys(descriptions).length > 0 ? descriptions : undefined,
        readOnlyMembers: readOnlyMembers.length > 0 ? readOnlyMembers : undefined,
        runOn: updates.runOn === null ? undefined : updates.runOn !== undefined ? parseRunOn(updates.runOn) : current.runOn,
        orchestratorProcessId: current.orchestratorProcessId,
        adoptedAt: current.adoptedAt,
        threadMarks: current.threadMarks,
        pinnedThreads: current.pinnedThreads,
        sandboxSetup: patchSandboxSetup(current.sandboxSetup, updates.sandboxSetup),
        icon: updates.icon === null ? undefined : updates.icon !== undefined ? checkAppearanceKey('icon', updates.icon) : current.icon,
        color: updates.color === null ? undefined : updates.color !== undefined ? checkAppearanceKey('color', updates.color) : current.color,
        archivedAt: updates.archived === undefined ? current.archivedAt
            : updates.archived ? (current.archivedAt ?? new Date().toISOString()) : undefined,
        pinnedAt: updates.pinned === undefined ? current.pinnedAt
            : updates.pinned ? (current.pinnedAt ?? new Date().toISOString()) : undefined,
        instructions: updates.instructions === undefined ? current.instructions : checkInstructions(updates.instructions),
        pinnedFiles: current.pinnedFiles,
        models: patchModels(current.models, updates.models),
        usageLimitAutoRetry: updates.usageLimitAutoRetry === undefined ? current.usageLimitAutoRetry
            : updates.usageLimitAutoRetry ?? undefined,
        memberChatsInRepos: updates.memberChatsInRepos === undefined ? current.memberChatsInRepos
            : updates.memberChatsInRepos || undefined,
        environmentId: updates.environmentId === undefined ? current.environmentId : checkEnvironmentId(updates.environmentId),
        pausedAt: current.pausedAt,
        pausedChats: current.pausedChats,
        notifications: updates.notifications === undefined ? current.notifications : parseNotificationSwitches(updates.notifications),
        remoteRepos: current.remoteRepos,
        repoPins: current.repoPins,
    };
    writeGroupFile(dataDir, groupId, next);
    if (next.name !== current.name) {
        await store.updateWorkspace(groupId, { name: next.name });
    }
    return next;
}

function checkAppearanceKey(field: 'icon' | 'color', value: string): string {
    if (!isProjectAppearanceKey(value)) throw new RepoGroupValidationError(`${field} must be a short lowercase key`);
    return value;
}

function checkInstructions(value: string | null): string | undefined {
    if (value === null || !value.trim()) return undefined;
    if (value.length > PROJECT_INSTRUCTIONS_MAX_LENGTH) {
        throw new RepoGroupValidationError(`instructions must be at most ${PROJECT_INSTRUCTIONS_MAX_LENGTH} characters`);
    }
    return value;
}

function patchModels(current: RepoGroupModels | undefined, patch: RepoGroupSettingsUpdate['models']): RepoGroupModels | undefined {
    if (!patch) return current;
    const next: RepoGroupModels = { ...current };
    for (const role of ['orchestrator', 'threads'] as const) {
        if (patch[role] === undefined) continue;
        const choice = parseModelChoice(patch[role]);
        if (choice) next[role] = choice;
        else delete next[role];
    }
    return next.orchestrator || next.threads ? next : undefined;
}

function patchSandboxSetup(
    current: Record<string, RepoGroupSandboxSetup> | undefined,
    patch: Record<string, RepoGroupSandboxSetup | null> | undefined,
): Record<string, RepoGroupSandboxSetup> | undefined {
    if (!patch) return current;
    const next = { ...current };
    for (const [key, entry] of Object.entries(patch)) {
        const setup = parseSandboxSetupEntry(entry);
        if (setup) next[key] = setup;
        else delete next[key];
    }
    return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Record `processId` as the group's orchestrator unless it already has one
 * whose process still exists or is still waiting in the queue (`isQueued`;
 * a queued chat has no process yet). Returns the orchestrator id the group ends up
 * with, or `undefined` when the group does not exist.
 */
export async function claimRepoGroupOrchestrator(
    dataDir: string,
    store: ProcessStore,
    groupId: string,
    processId: string,
    isQueued: (processId: string) => boolean = () => false,
): Promise<string | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current) return undefined;
        const existing = current.orchestratorProcessId;
        if (existing && existing !== processId && (isQueued(existing) || await store.getProcess(existing))) return existing;
        writeGroupFile(dataDir, groupId, { ...current, orchestratorProcessId: processId, adoptedAt: current.adoptedAt ?? new Date().toISOString() });
        return processId;
    });
}

/**
 * A project file path as stored in {@link RepoGroupFile.pinnedFiles}: forward
 * slashes, no leading `./` or `/`, no empty, `.` or `..` segments. Undefined
 * when the path is not a plain relative path.
 */
export function normalizeProjectFilePath(value: string): string | undefined {
    if (value.includes('\0')) return undefined;
    const parts = value.replace(/\\/g, '/').split('/').filter(part => part !== '' && part !== '.');
    if (parts.length === 0 || parts.some(part => part === '..') || /^[a-zA-Z]:$/.test(parts[0])) return undefined;
    return parts.join('/');
}

function parseRepoPins(value: unknown): Record<string, string[]> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out: Record<string, string[]> = {};
    let total = 0;
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        if (!key || key.length > 512) continue;
        const pins = parsePinnedFiles(raw)?.slice(0, PROJECT_PINNED_FILES_MAX - total);
        if (!pins?.length) continue;
        out[key] = pins;
        total += pins.length;
    }
    return total > 0 ? out : undefined;
}

function parsePinnedFiles(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const parsed = [...new Set(value
        .map(entry => typeof entry === 'string' ? normalizeProjectFilePath(entry) : undefined)
        .filter((entry): entry is string => !!entry))].slice(0, PROJECT_PINNED_FILES_MAX);
    return parsed.length > 0 ? parsed : undefined;
}

/**
 * Change the project's pinned files: pin or unpin one path, or follow a
 * rename/move (`from` -> `to`; a folder carries the pins under it) or a delete
 * (`removed`; a folder drops the pins under it). Returns the resulting pins,
 * or `undefined` when the group does not exist.
 */
export async function updateRepoGroupPinnedFiles(
    dataDir: string,
    groupId: string,
    change: { pin: string; pinned: boolean } | { from: string; to: string } | { removed: string },
): Promise<string[] | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current) return undefined;
        const pins = current.pinnedFiles ?? [];
        const under = (pin: string, base: string) => pin === base || pin.startsWith(`${base}/`);
        let next: string[];
        if ('pin' in change) {
            next = change.pinned ? [...pins.filter(p => p !== change.pin), change.pin] : pins.filter(p => p !== change.pin);
            if (next.length > PROJECT_PINNED_FILES_MAX) {
                throw new RepoGroupValidationError(`A project can pin at most ${PROJECT_PINNED_FILES_MAX} files`);
            }
        } else if ('from' in change) {
            next = pins.map(p => under(p, change.from) ? change.to + p.slice(change.from.length) : p);
        } else {
            next = pins.filter(p => !under(p, change.removed));
        }
        next = [...new Set(next)];
        if (next.join('\n') !== pins.join('\n')) {
            writeGroupFile(dataDir, groupId, { ...current, pinnedFiles: next.length > 0 ? next : undefined });
        }
        return next;
    });
}

/**
 * Projects look thread bookkeeping: `adopt` stamps {@link RepoGroupFile.adoptedAt}
 * once; `mark` resolves or reopens one thread as of now. Returns the group's
 * resulting state, or `undefined` when the group does not exist.
 */
export async function updateRepoGroupThreads(
    dataDir: string,
    groupId: string,
    input: { adopt?: boolean; mark?: { threadId: string; resolved: boolean; remindAt?: string } },
    now: () => Date = () => new Date(),
): Promise<Pick<RepoGroupFile, 'adoptedAt' | 'threadMarks'> | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current) return undefined;
        const stamp = now().toISOString();
        const adoptedAt = current.adoptedAt ?? (input.adopt || input.mark ? stamp : undefined);
        const threadMarks = input.mark
            ? { ...current.threadMarks, [input.mark.threadId]: {
                resolved: input.mark.resolved, at: stamp,
                // A reminder only sets an open thread aside; resolving drops it.
                ...(input.mark.remindAt && !input.mark.resolved ? { remindAt: input.mark.remindAt } : {}),
            } }
            : current.threadMarks;
        if (adoptedAt !== current.adoptedAt || threadMarks !== current.threadMarks) {
            writeGroupFile(dataDir, groupId, { ...current, adoptedAt, threadMarks });
        }
        return { ...(adoptedAt ? { adoptedAt } : {}), ...(threadMarks ? { threadMarks } : {}) };
    });
}

/** Most pinned threads a project keeps; the oldest pins drop first past it. */
export const MAX_PINNED_THREADS = 500;

/**
 * Pin (`true`, stamped now) or unpin (`false`) a project's threads by thread
 * id. Pinning a pinned thread keeps its first pin time. Returns the group's
 * resulting pins, or `undefined` when the group does not exist.
 */
export async function updateRepoGroupThreadPins(
    dataDir: string,
    groupId: string,
    pins: Readonly<Record<string, boolean>>,
    now: () => Date = () => new Date(),
): Promise<Record<string, string> | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current) return undefined;
        const stamp = now().toISOString();
        const next: Record<string, string> = { ...current.pinnedThreads };
        for (const [threadId, pinned] of Object.entries(pins)) {
            if (!threadId) continue;
            if (!pinned) delete next[threadId];
            else if (!next[threadId]) next[threadId] = stamp;
        }
        const kept = Object.entries(next).sort((a, b) => Date.parse(b[1]) - Date.parse(a[1])).slice(0, MAX_PINNED_THREADS);
        const pinnedThreads = Object.fromEntries(kept);
        const before = current.pinnedThreads ?? {};
        const changed = kept.length !== Object.keys(before).length || kept.some(([id, at]) => before[id] !== at);
        if (changed) writeGroupFile(dataDir, groupId, { ...current, pinnedThreads });
        return pinnedThreads;
    });
}

/**
 * Resolve a group's members against the live workspace registry. Members
 * whose workspace was removed, or whose root path no longer exists on disk,
 * are returned marked stale so callers can skip them for context injection
 * and surface them in the edit dialog. Strict reads reject missing or malformed
 * membership files.
 */
export async function resolveRepoGroupMembers(
    dataDir: string,
    store: Pick<ProcessStore, 'getWorkspaces'>,
    groupId: string,
    options: { strict?: boolean } = {},
): Promise<RepoGroupMember[]> {
    const file = readRepoGroup(dataDir, groupId, { strictMembers: options.strict });
    if (!file && options.strict) throw new Error('Project membership is unavailable.');
    if (!file) return [];
    const registered = new Map((await store.getWorkspaces()).map(w => [w.id, w]));
    return file.members.map((workspaceId): RepoGroupMember => {
        const description = file.descriptions?.[workspaceId];
        const readOnly = file.readOnlyMembers?.includes(workspaceId) ?? false;
        const policy = { readOnly, ...(description ? { description } : {}) };
        const ws = registered.get(workspaceId);
        if (!ws) {
            return { workspaceId, stale: true, staleReason: 'workspace-removed', ...policy };
        }
        if (!fs.existsSync(ws.rootPath)) {
            return { workspaceId, stale: true, staleReason: 'path-missing', name: ws.name, rootPath: ws.rootPath, ...policy };
        }
        return { workspaceId, stale: false, name: ws.name, rootPath: ws.rootPath, ...policy };
    });
}

/**
 * Delete a group: deregisters the workspace so it disappears from the
 * picker, but leaves `<dataDir>/repos/<groupId>/` (notes, membership file,
 * process history) on disk. Returns true when the workspace was registered.
 */
export async function deleteRepoGroup(store: ProcessStore, groupId: string): Promise<boolean> {
    if (!isRepoGroupWorkspaceId(groupId)) return false;
    return store.removeWorkspace(groupId);
}

/**
 * Clear every reminder in the group that is due at `now`: the thread comes
 * back to its normal group. Returns the thread ids that came back.
 */
export async function clearDueThreadReminders(dataDir: string, groupId: string, now: Date = new Date()): Promise<string[]> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current?.threadMarks) return [];
        const due: string[] = [];
        const threadMarks: Record<string, RepoGroupThreadMark> = {};
        for (const [threadId, mark] of Object.entries(current.threadMarks)) {
            if (mark.remindAt && Date.parse(mark.remindAt) <= now.getTime()) {
                due.push(threadId);
                threadMarks[threadId] = { resolved: false, at: mark.at };
            } else {
                threadMarks[threadId] = mark;
            }
        }
        if (due.length > 0) writeGroupFile(dataDir, groupId, { ...current, threadMarks });
        return due;
    });
}

/**
 * Pause or resume a project: `pausedAt` set pauses it (keeping the first
 * pause time) and records `pausedChats`; null resumes it and clears both.
 * Returns the group's state before the change, or `undefined` when the group
 * does not exist.
 */
export async function setRepoGroupPaused(
    dataDir: string,
    groupId: string,
    input: { pausedAt: string; pausedChats: string[] } | null,
): Promise<Pick<RepoGroupFile, 'pausedAt' | 'pausedChats'> | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current) return undefined;
        const before = { ...(current.pausedAt ? { pausedAt: current.pausedAt } : {}), ...(current.pausedChats ? { pausedChats: current.pausedChats } : {}) };
        if (input) {
            const pausedChats = [...new Set([...(current.pausedChats ?? []), ...input.pausedChats])];
            writeGroupFile(dataDir, groupId, { ...current, pausedAt: current.pausedAt ?? input.pausedAt, pausedChats });
        } else if (current.pausedAt) {
            writeGroupFile(dataDir, groupId, { ...current, pausedAt: undefined, pausedChats: undefined });
        }
        return before;
    });
}
