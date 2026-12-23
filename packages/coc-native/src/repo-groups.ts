/**
 * Repo groups, run natively (`rust/core/src/repo_groups`): the dashboard's
 * projects.
 *
 * A repo group is a named virtual workspace (own root under
 * `<dataDir>/repos/<groupId>/`, no git) that references a set of
 * already-registered repo workspaces. Membership is persisted as `group.json`
 * in the group root, holding member workspace ids only; member names and local
 * paths are always resolved from the workspace registry at read time, never
 * denormalized into the file.
 *
 * The file, its validation and the read-only / read-write access rules are
 * native. The workspace registry and the process store stay with the caller,
 * so each function here reads them, makes one native call, and applies what
 * the registry must learn. Was coc `server/workspaces/repo-group-workspace.ts`
 * and its access-policy, exclusive-writer and project-order neighbours.
 */

import * as path from 'node:path';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeRepoGroupsAddon {
    repoGroupRun: typeof Bindings.repoGroupRun;
    repoGroupLock: typeof Bindings.repoGroupLock;
    repoGroupIsId: typeof Bindings.repoGroupIsId;
    repoGroupIsEnvironmentId: typeof Bindings.repoGroupIsEnvironmentId;
    repoGroupIsAppearanceKey: typeof Bindings.repoGroupIsAppearanceKey;
    repoGroupIsSafeBranchName: typeof Bindings.repoGroupIsSafeBranchName;
    repoGroupUrlHasCredentials: typeof Bindings.repoGroupUrlHasCredentials;
    repoGroupRedactUrlCredentials: typeof Bindings.repoGroupRedactUrlCredentials;
    repoGroupNormalizeFilePath: typeof Bindings.repoGroupNormalizeFilePath;
    repoGroupParseModelChoice: typeof Bindings.repoGroupParseModelChoice;
    repoGroupParseSandboxSetup: typeof Bindings.repoGroupParseSandboxSetup;
    repoGroupRootsOverlap: typeof Bindings.repoGroupRootsOverlap;
}

const ADDON_FUNCTIONS: readonly (keyof NativeRepoGroupsAddon)[] = [
    'repoGroupRun',
    'repoGroupLock',
    'repoGroupIsId',
    'repoGroupIsEnvironmentId',
    'repoGroupIsAppearanceKey',
    'repoGroupIsSafeBranchName',
    'repoGroupUrlHasCredentials',
    'repoGroupRedactUrlCredentials',
    'repoGroupNormalizeFilePath',
    'repoGroupParseModelChoice',
    'repoGroupParseSandboxSetup',
    'repoGroupRootsOverlap',
];

let cached: NativeRepoGroupsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeRepoGroups(): NativeRepoGroupsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && ADDON_FUNCTIONS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeRepoGroupsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the repo groups capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Prefix identifying repo-group workspace IDs without a registry lookup. */
export const REPO_GROUP_ID_PREFIX = 'group-';

/** Membership file name inside the group workspace root. */
export const REPO_GROUP_FILE_NAME = 'group.json';

/** Longest per-member description accepted on write. */
export const REPO_GROUP_DESCRIPTION_MAX_LENGTH = 280;

/** Longest project instructions accepted on write. */
export const PROJECT_INSTRUCTIONS_MAX_LENGTH = 16_000;

/** Longest project name accepted; longer names are refused, not cut. */
export const MAX_PROJECT_NAME_LENGTH = 100;

/** Folder name, inside the group root, of the project's shared files. */
export const PROJECT_FILES_DIR_NAME = 'files';

/** Most files a project can pin. */
export const PROJECT_PINNED_FILES_MAX = 50;

/** Most pinned threads a project keeps; the oldest pins drop first past it. */
export const MAX_PINNED_THREADS = 500;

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

/** A project's notification switches. */
export interface ProjectNotificationSwitches {
    needsInput?: boolean;
    projectChat?: boolean;
    threads?: boolean;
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
    /** RepoGroupRegistry workspace name; absent when the workspace was removed. */
    name?: string;
    /** RepoGroupRegistry absolute root path; absent when the workspace was removed. */
    rootPath?: string;
    /** This group's note about the member; absent when unset. */
    description?: string;
    /** Whether provider tools must enforce this member root as read-only. */
    readOnly: boolean;
}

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

/** A workspace as the registry lists it; the part groups read. */
export interface RepoGroupWorkspace {
    id: string;
    name: string;
    rootPath: string;
    virtual?: boolean;
    /** The checkout's git remote; project context reads it. */
    remoteUrl?: string;
}

export type RepoGroupRegistry = { getWorkspaces(): Promise<readonly RepoGroupWorkspace[]> };

/** Why a new writer was refused, one per member and blocking group. */
export interface RepoGroupWriterConflict {
    workspaceId: string;
    writerWorkspaceId?: string;
    writerGroupId: string;
    writerGroupName: string;
    writerGroupLink: string;
    reason: 'writer-exists' | 'unresolved-membership';
}

/** Every repo's sharing and writers; see {@link getRepoGroupAccess}. */
export interface RepoGroupAccess {
    enabled: boolean;
    members: Array<{ workspaceId: string; shared: boolean; unresolved: boolean; writers: RepoGroupWriterConflict[] }>;
}

export interface RepoGroupAccessPolicy {
    liveMembers: Array<RepoGroupMember & { rootPath: string }>;
    writableDirectories: string[];
    readOnlyDirectories: string[];
}

export interface RepoGroupCreateInput {
    name: string;
    members: string[];
    descriptions?: Record<string, string>;
    readOnly?: Record<string, boolean>;
    /** Where new chats run; see {@link RepoGroupFile.runOn}. */
    runOn?: RepoGroupRunOn | null;
}

/** Descriptions, read-only flags and sandbox setups are partial patches. */
export type RepoGroupUpdate = {
    name?: string;
    members?: string[];
    /** An empty string clears that member's description. */
    descriptions?: Record<string, string>;
    readOnly?: Record<string, boolean>;
    /** `null` runs new chats on this server again. */
    runOn?: RepoGroupRunOn | null;
    /** `null` or an empty entry clears it. */
    sandboxSetup?: Record<string, RepoGroupSandboxSetup | null>;
} & RepoGroupAppearanceUpdate & RepoGroupSettingsUpdate;

/** Raised when create/update input fails shape or registry validation. */
export class RepoGroupValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RepoGroupValidationError';
    }
}

/** Raised when a read-only root overlaps a writable one. */
export class RepoGroupAccessPolicyError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'RepoGroupAccessPolicyError';
    }
}

/** Raised when exclusive-writer admission refuses a save; an HTTP 409. */
export class RepoGroupConflictError extends Error {
    readonly statusCode = 409;
    constructor(message: string, readonly code: string, readonly details: unknown) {
        super(message);
        this.name = 'RepoGroupConflictError';
    }
}

interface NativeFailure {
    kind: 'error' | 'validation' | 'access-policy' | 'conflict' | 'fs';
    message: string;
    code?: string;
    details?: unknown;
}

function toError({ kind, message, code, details }: NativeFailure): Error {
    switch (kind) {
        case 'validation': return new RepoGroupValidationError(message);
        case 'access-policy': return new RepoGroupAccessPolicyError(message);
        case 'conflict': return new RepoGroupConflictError(message, code ?? '', details);
        default: return Object.assign(new Error(message), code ? { code } : {});
    }
}

/** Runs one native group operation; for the wrappers beside this one (project context, access, chat context). */
export function runRepoGroupOp<T>(dataDir: string, op: { op: string; [key: string]: unknown }, now: Date = new Date()): T {
    const answer = JSON.parse(loadNativeRepoGroups().repoGroupRun(dataDir, JSON.stringify(op), now.toISOString())) as
        { value?: T; error?: NativeFailure };
    if (answer.error) throw toError(answer.error);
    return answer.value as T;
}

/** What native operations read of the registry. */
export async function repoGroupRegistrySnapshot(store: RepoGroupRegistry): Promise<RepoGroupWorkspace[]> {
    return (await store.getWorkspaces()).map(({ id, name, rootPath, virtual, remoteUrl }) => ({ id, name, rootPath, virtual, remoteUrl }));
}

// ---------------------------------------------------------------- values

export function isRepoGroupWorkspaceId(id: string): boolean {
    return typeof id === 'string' && loadNativeRepoGroups().repoGroupIsId(id);
}

export function isProjectAppearanceKey(value: unknown): value is string {
    return typeof value === 'string' && loadNativeRepoGroups().repoGroupIsAppearanceKey(value);
}

/** Environment ids are `env_` + hex (see coc `environments/environment-store.ts`). */
export function isEnvironmentId(value: unknown): value is string {
    return typeof value === 'string' && loadNativeRepoGroups().repoGroupIsEnvironmentId(value);
}

/** A branch name git would accept as a ref and that cannot be read as an option. */
export function isSafeBranchName(value: string): boolean {
    return loadNativeRepoGroups().repoGroupIsSafeBranchName(value);
}

/**
 * True when a repo URL carries credentials: a password anywhere, or a user
 * name on http(s). Allowed: `ssh://git@host`, `git@host:path`, and Azure
 * DevOps clone URLs whose user name is the organization (`https://org@dev.azure.com/org/...`).
 */
export function repoUrlHasCredentials(url: string): boolean {
    return loadNativeRepoGroups().repoGroupUrlHasCredentials(url);
}

/** Replace the user name and password in any URL inside `text` with `***`. */
export function redactUrlCredentials(text: string): string {
    return loadNativeRepoGroups().repoGroupRedactUrlCredentials(text);
}

/**
 * A project file path as stored in {@link RepoGroupFile.pinnedFiles}: forward
 * slashes, no leading `./` or `/`, no empty, `.` or `..` segments. Undefined
 * when the path is not a plain relative path.
 */
export function normalizeProjectFilePath(value: string): string | undefined {
    return loadNativeRepoGroups().repoGroupNormalizeFilePath(value) ?? undefined;
}

/** A model choice, or undefined when it picks nothing. Tolerates junk. */
export function parseModelChoice(value: unknown): RepoGroupModelChoice | undefined {
    const parsed = loadNativeRepoGroups().repoGroupParseModelChoice(JSON.stringify(value ?? null));
    return parsed ? JSON.parse(parsed) as RepoGroupModelChoice : undefined;
}

/** One member's setup, or undefined when it sets nothing. Tolerates junk. */
export function parseSandboxSetupEntry(value: unknown): RepoGroupSandboxSetup | undefined {
    const parsed = loadNativeRepoGroups().repoGroupParseSandboxSetup(JSON.stringify(value ?? null));
    return parsed ? JSON.parse(parsed) as RepoGroupSandboxSetup : undefined;
}

/** The project's shared files folder: kept across threads, readable and writable by every chat. */
export function projectFilesRoot(dataDir: string, groupId: string): string {
    return path.join(dataDir, 'repos', groupId, PROJECT_FILES_DIR_NAME);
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

// ---------------------------------------------------------------- the file

// Serialize admission and persistence together, including saves from separate route registrations.
// The lock file does the same across processes: coc-server changes projects too.
const mutations = new Map<string, Promise<void>>();

/** Runs `operation` after every earlier mutation of the same data dir. */
export async function withRepoGroupMutation<T>(dataDir: string, operation: () => T | Promise<T>): Promise<T> {
    const key = path.resolve(dataDir);
    const previous = mutations.get(key) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    mutations.set(key, pending);
    await previous;
    try {
        const lock = await loadNativeRepoGroups().repoGroupLock(key);
        try {
            return await operation();
        } finally {
            lock.release();
        }
    } finally {
        release();
        if (mutations.get(key) === pending) mutations.delete(key);
    }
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
    return runRepoGroupOp(dataDir, { op: 'read', groupId, strict: options.strictMembers });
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
        const file = await change(current);
        if (!file) return current;
        runRepoGroupOp(dataDir, { op: 'write', groupId, file });
        return readRepoGroup(dataDir, groupId);
    });
}

/**
 * Create a repo group: validates members against the registry (only
 * registered, non-virtual workspaces), persists `group.json` under a fresh
 * root at `<dataDir>/repos/<groupId>/`, and registers the group as a virtual
 * workspace.
 */
export async function createRepoGroup(
    dataDir: string,
    store: RepoGroupRegistry & { registerWorkspace(workspace: RepoGroupWorkspace): Promise<unknown> },
    input: RepoGroupCreateInput,
    options: { exclusiveWriter?: boolean } = {},
): Promise<RepoGroupWorkspace> {
    return withRepoGroupMutation(dataDir, async () => {
        const workspaces = await repoGroupRegistrySnapshot(store);
        const workspace = runRepoGroupOp<RepoGroupWorkspace>(dataDir, { op: 'create', input, workspaces, exclusiveWriter: options.exclusiveWriter });
        await store.registerWorkspace(workspace);
        return workspace;
    });
}

/**
 * Update a group's name, membership and settings. Member changes are
 * validated exactly like creation. A rename also updates the registered
 * workspace name so the picker stays in sync. Returns the updated file, or
 * `undefined` when the group does not exist.
 */
export async function updateRepoGroup(
    dataDir: string,
    store: RepoGroupRegistry & { updateWorkspace(id: string, updates: { name: string }): Promise<unknown> },
    groupId: string,
    updates: RepoGroupUpdate,
    options: { exclusiveWriter?: boolean } = {},
): Promise<RepoGroupFile | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const current = readRepoGroup(dataDir, groupId);
        if (!current) return undefined;
        const workspaces = await repoGroupRegistrySnapshot(store);
        const next = runRepoGroupOp<RepoGroupFile | undefined>(dataDir, { op: 'update', groupId, updates, workspaces, exclusiveWriter: options.exclusiveWriter });
        if (next && next.name !== current.name) await store.updateWorkspace(groupId, { name: next.name });
        return next;
    });
}

/**
 * Record `processId` as the group's orchestrator unless it already has one
 * whose process still exists or is still waiting in the queue (`isQueued`;
 * a queued chat has no process yet). Returns the orchestrator id the group ends up
 * with, or `undefined` when the group does not exist.
 */
export async function claimRepoGroupOrchestrator(
    dataDir: string,
    store: { getProcess(id: string): Promise<unknown> },
    groupId: string,
    processId: string,
    isQueued: (processId: string) => boolean = () => false,
): Promise<string | undefined> {
    return withRepoGroupMutation(dataDir, async () => {
        const existing = readRepoGroup(dataDir, groupId)?.orchestratorProcessId;
        if (existing && existing !== processId && (isQueued(existing) || await store.getProcess(existing))) return existing;
        return runRepoGroupOp<string | undefined>(dataDir, { op: 'claimOrchestrator', groupId, processId });
    });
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
    return withRepoGroupMutation(dataDir, () => runRepoGroupOp<string[] | undefined>(dataDir, { op: 'pinnedFiles', groupId, change }));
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
    return withRepoGroupMutation(dataDir, () =>
        runRepoGroupOp<Pick<RepoGroupFile, 'adoptedAt' | 'threadMarks'> | undefined>(dataDir, { op: 'threads', groupId, input }, now()));
}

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
    return withRepoGroupMutation(dataDir, () =>
        runRepoGroupOp<Record<string, string> | undefined>(dataDir, { op: 'threadPins', groupId, pins }, now()));
}

/**
 * Clear every reminder in the group that is due at `now`: the thread comes
 * back to its normal group. Returns the thread ids that came back.
 */
export async function clearDueThreadReminders(dataDir: string, groupId: string, now: Date = new Date()): Promise<string[]> {
    return withRepoGroupMutation(dataDir, () => runRepoGroupOp<string[] | undefined>(dataDir, { op: 'clearDueReminders', groupId }, now) ?? []);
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
    return withRepoGroupMutation(dataDir, () =>
        runRepoGroupOp<Pick<RepoGroupFile, 'pausedAt' | 'pausedChats'> | undefined>(dataDir, { op: 'setPaused', groupId, input }));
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
    store: RepoGroupRegistry,
    groupId: string,
    options: { strict?: boolean } = {},
): Promise<RepoGroupMember[]> {
    return runRepoGroupOp(dataDir, { op: 'resolveMembers', groupId, strict: options.strict, workspaces: await repoGroupRegistrySnapshot(store) });
}

/**
 * Delete a group: deregisters the workspace so it disappears from the
 * picker, but leaves `<dataDir>/repos/<groupId>/` (notes, membership file,
 * process history) on disk. Returns true when the workspace was registered.
 */
export async function deleteRepoGroup(
    store: { removeWorkspace(id: string): Promise<boolean> },
    groupId: string,
): Promise<boolean> {
    if (!isRepoGroupWorkspaceId(groupId)) return false;
    return store.removeWorkspace(groupId);
}

// ---------------------------------------------------------------- access

/** True when two roots are the same folder or one holds the other. */
export function repoGroupRootsOverlap(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
    return loadNativeRepoGroups().repoGroupRootsOverlap(left, right, platform);
}

/** Splits the live members into writable and read-only directories, by real path. */
export function buildRepoGroupAccessPolicy(members: readonly RepoGroupMember[]): RepoGroupAccessPolicy {
    return runRepoGroupOp('', { op: 'policy', members });
}

/** Advisory snapshot only; admission remains authoritative at save time. */
export async function getRepoGroupAccess(
    dataDir: string, store: RepoGroupRegistry, enabled: boolean, groupId?: string,
): Promise<RepoGroupAccess> {
    if (!enabled) return { enabled: false, members: [] };
    return runRepoGroupOp(dataDir, { op: 'access', groupId, workspaces: await repoGroupRegistrySnapshot(store) });
}

// ---------------------------------------------------------------- order

/** File, in the data dir, of the user's saved project order. */
export const PROJECT_ORDER_FILE_NAME = 'project-order.json';

/** The saved order; empty when nothing was saved or the file is unreadable. */
export function readSavedProjectOrder(dataDir: string): string[] {
    return runRepoGroupOp(dataDir, { op: 'readOrder' });
}

export function writeSavedProjectOrder(dataDir: string, ids: readonly string[]): void {
    runRepoGroupOp(dataDir, { op: 'writeOrder', ids });
}
