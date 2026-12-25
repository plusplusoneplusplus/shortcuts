import type { AutoCompactSettingsRequest } from './processes';

/**
 * Repo sandboxes: a CoC server hosting throwaway worktree sets for repo URLs
 * on behalf of another CoC server's project.
 *
 * The host keeps one shared clone per repo URL and, per sandbox, one worktree
 * per repo on a fresh `coc/<slug>-<8hex>` branch under a single sandbox folder.
 * The sandbox folder is registered as a hidden workspace, so chats queued with
 * its `workspaceId` run there with the normal queue and process store.
 */

/**
 * Lifecycle of a sandbox on the host. `parked`: its folder is gone but each
 * writable repo's branch (with a snapshot commit of any uncommitted work) is
 * kept in the clone cache, so it can be restored; parked sandboxes are removed
 * for good after 30 days.
 */
export type SandboxStatus = 'preparing' | 'ready' | 'failed' | 'parked' | 'removed';

/** One repo requested for a sandbox. */
export interface SandboxRepoRequest {
    /** Clone URL: `https://`, `ssh://` or scp-style `git@host:owner/repo`. */
    url: string;
    /** Branch, tag or commit to start from. Defaults to the remote's default branch. */
    baseRef?: string;
    /** Check out detached for reading only; no branch is created. */
    readOnly?: boolean;
    /** Shell command run in the repo's worktree once it is checked out (e.g. `npm ci`). */
    setupCommand?: string;
}

/** Who asked for a sandbox. Informational: used to list a project's sandboxes, grants nothing. */
export interface SandboxOrigin {
    /** Durable identity of the requesting CoC server. */
    server: string;
    /** Requesting project (repo group) id on that server. */
    project?: string;
    /** The project's instructions, added to every chat in the sandbox. */
    instructions?: string;
    /** The requesting server's machine name, for people to read; a label the host saved for that server comes first. */
    label?: string;
}

export interface CreateSandboxRequest {
    repos: SandboxRepoRequest[];
    /**
     * Repos the sandbox can add later, on demand (`POST /api/sandboxes/:id/repos`),
     * instead of checking them out up front.
     */
    available?: SandboxRepoRequest[];
    /** Chat or task title; used for the branch slug and the workspace name. */
    title?: string;
    origin?: SandboxOrigin;
    /** Retry key: a request with the same key within 24 hours returns the sandbox the first one made. */
    requestId?: string;
    /** First message to queue in the sandbox once it is ready (a sandbox thread). */
    firstChat?: SandboxFirstChatRequest;
    /**
     * One of the HOST server's environments: its per-repo setup fills repos
     * that name no `setupCommand`, and its variables and secrets are set for
     * setup commands and the sandbox's chats.
     */
    environmentId?: string;
    /**
     * The requesting project's own MCP servers and skills and its off lists,
     * for the sandbox's chats. Kept in the sandbox's data folder.
     */
    projectExtensions?: SandboxProjectExtensions;
    /** The requesting project's enabled plugins and Global skills for a remote sandbox. */
    pluginSnapshot?: SandboxPluginSnapshot;
}

export interface SandboxPluginFile {
    path: string;
    content: string;
    executable?: boolean;
}

export interface SandboxPluginSnapshot {
    globalEnabled: boolean;
    globalDisabledSkills: string[];
    globalSkills: Array<{ name: string; files: SandboxPluginFile[] }>;
    plugins: Array<{
        id: string;
        source:
            | { kind: 'github'; host: string; owner: string; repo: string; sha: string; path?: string }
            | { kind: 'files'; files: SandboxPluginFile[] };
    }>;
}

/** What a project adds to, or turns off for, a sandbox's chats. */
export interface SandboxProjectExtensions {
    /** The project's own MCP servers: its `.vscode/mcp.json` `servers` map (env values included). */
    mcpServers?: Record<string, unknown>;
    /** MCP server names the project turned off. */
    mcpOff?: string[];
    /** Skill names the project turned off. */
    skillsOff?: string[];
    /** The project's own skills; file content is base64. */
    skills?: Array<{ name: string; files: Array<{ path: string; content: string }> }>;
}

/** The first chat a sandbox thread queues once its sandbox is ready. */
export interface SandboxFirstChatRequest {
    autoCompact?: AutoCompactSettingsRequest;
    content: string;
    /** Default `autopilot`. */
    mode?: 'ask' | 'autopilot';
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    effortTier?: string;
    /** The user's time zone. */
    timeZone?: string;
    /** Task attachments (`payload.attachments`) for uploads the content names, sent by another server. */
    attachments?: unknown[];
}

/** Where a sandbox's first chat stands. */
export interface SandboxFirstChat {
    state: 'pending' | 'started' | 'failed';
    processId?: string;
    error?: string;
    /** When the host queued it (state `started`). */
    queuedAt?: string;
}

/**
 * A step of preparing a sandbox: `slot` waits for a free prepare slot, `clone`
 * makes the shared bare repo (first use) and `fetch` updates it, `base`
 * resolves the base commit and checkout size, `worktree` is `git worktree add`,
 * `copy` brings in ignored files, `setup` runs the repo's setup command and
 * `finish` is the host's own last step (Git credentials and the like), and
 * `warm` resets a prewarmed spare checkout in place of `worktree`.
 */
export type SandboxStartupStepName = 'slot' | 'clone' | 'fetch' | 'base' | 'worktree' | 'submodules' | 'copy' | 'setup' | 'finish' | 'warm';

export interface SandboxStartupStep {
    step: SandboxStartupStepName;
    /** Repo folder name; absent for sandbox-wide steps. */
    repo?: string;
    ms: number;
    failed?: boolean;
}

/** How long a sandbox took to get ready, step by step (measured on its host). */
export interface SandboxStartup {
    steps: SandboxStartupStep[];
    /** From the create request to `ready` or `failed`; absent while preparing. */
    totalMs?: number;
}

/** A repo a sandbox can add on demand: checked out on the sandbox's branch when asked. */
export interface SandboxAvailableRepo {
    url: string;
    /** Folder name it will get inside the sandbox root. */
    name: string;
    readOnly: boolean;
    baseRef?: string;
    setupCommand?: string;
}

/** Body of `POST /api/sandboxes/:id/repos`: one available repo, by folder name or URL. */
export interface AddSandboxRepoRequest {
    repo: string;
}

/** One repo inside a sandbox. */
export interface SandboxRepo {
    url: string;
    /** Folder name inside the sandbox root. */
    name: string;
    /** Absolute worktree path on the host. */
    path: string;
    readOnly: boolean;
    baseRef?: string;
    /** Commit the worktree started from (set once prepared). */
    baseSha?: string;
    /** Pull request opened from this repo's sandbox branch. */
    pullRequest?: SandboxPullRequest;
    /** Ignored files copied in from the project's own folder (local sandboxes). */
    copied?: string[];
    /** How the setup command went; absent when the repo has none. */
    setup?: SandboxSetupResult;
}

/**
 * Where a sandbox pull request stands. The host re-reads open and draft PRs in
 * the background, so a PR merged or closed outside CoC shows up within a minute.
 */
export type SandboxPullRequestState = 'open' | 'draft' | 'merged' | 'closed';

export interface SandboxPullRequest {
    url: string;
    id: number;
    /** Absent on PRs recorded before states were tracked (read as open). */
    state?: SandboxPullRequestState;
    /** When `state` was last seen to change. */
    stateAt?: string;
}

/** True once a PR is merged or closed: nothing is left to review. */
export function isPullRequestSettled(pr: { state?: SandboxPullRequestState }): boolean {
    return pr.state === 'merged' || pr.state === 'closed';
}

/** Outcome of a repo's setup command; a failure leaves the sandbox usable. */
export interface SandboxSetupResult {
    command: string;
    ok: boolean;
    /** Last part of the command's output, or why copying/starting failed. */
    output?: string;
}

/** `POST /api/sandboxes/:id/pr`: open a pull request for each writable repo with commits. */
export interface CreateSandboxPullRequestsRequest {
    /** Defaults to the sandbox title. */
    title?: string;
    body?: string;
    draft?: boolean;
}

/**
 * One repo's result:
 * - `created` / `existing`: `url` is the pull request.
 * - `no-changes`: no commits on the sandbox branch.
 * - `uncommitted`: the worktree has uncommitted changes; commit them first.
 * - `failed`: pushing or opening the PR failed (`error`).
 */
export interface SandboxPullRequestResult {
    name: string;
    outcome: 'created' | 'existing' | 'no-changes' | 'uncommitted' | 'failed';
    url?: string;
    error?: string;
}

export interface SandboxPullRequestsResponse {
    sandbox: SandboxInfo;
    results: SandboxPullRequestResult[];
}

/** `POST /api/repo-groups/:id/remote-chats/:chatId/apply` body. */
export interface ApplySandboxRequest {
    /** `squash` (default): one commit with the chat title. `merge`: a merge commit keeping the sandbox commits. */
    mode?: 'squash' | 'merge';
}

/**
 * What applying a local sandbox did to one writable repo's folder:
 * - `applied`: the sandbox branch was merged into the folder's current branch (`commit`).
 * - `no-changes`: the sandbox has no commits; nothing to apply.
 * - `uncommitted`: the sandbox has uncommitted changes; ask the chat to commit them.
 * - `no-folder`: the project has no folder for this repo.
 * - `folder-dirty`: the folder has uncommitted changes; nothing was touched.
 * - `conflict`: the merge conflicted and was undone; the folder is as it was.
 * - `failed`: Git failed (`error`).
 */
export interface SandboxApplyResult {
    name: string;
    outcome: 'applied' | 'no-changes' | 'uncommitted' | 'no-folder' | 'folder-dirty' | 'conflict' | 'failed';
    /** Folder (workspace) name the repo was applied to. */
    folder?: string;
    commit?: string;
    error?: string;
}

export interface SandboxApplyResponse {
    results: SandboxApplyResult[];
}

/** A sandbox chat, as listed by the host. */
export interface SandboxChat {
    processId: string;
    title?: string;
    status: string;
    /** First words of the opening prompt. */
    promptPreview?: string;
    /** The chat in this sandbox that started this one, when one did. */
    parentProcessId?: string;
    /** Last activity (last event, else start). */
    activityAt?: string;
    /** When its latest run finished (completed, failed or cancelled). */
    endTime?: string;
    /** Unanswered ask-user questions: the chat is waiting on the user. */
    pendingAskUserCount?: number;
    /** Batch id of the oldest unanswered question set, while `pendingAskUserCount` is set. */
    pendingAskUserBatchId?: string;
    /** Open decision cards (request_decision) waiting on the user, whether or not a turn runs. */
    openDecisionCount?: number;
    /** One line on why the chat needs the user besides a question or decision (GitHub refused its push). */
    needsYouNote?: string;
    /** Start of the chat's latest reply. */
    lastReplyPreview?: string;
    /** What the running chat is doing now (its intent or current todo step). */
    liveStatus?: string;
    /** ISO time of the running chat's last stream output (now while a tool call is open). */
    lastOutputAt?: string;
    /** When the chat was resolved (closing its sandbox resolves it), if it has not run since. */
    resolvedAt?: string;
    /**
     * A server restart cut off its latest run and a "continue" is scheduled for
     * this time (ISO): the failed run is not final yet.
     */
    restartResumeAt?: string;
    /** Its latest run stopped on a usage limit and CoC retries it at this time (ISO); see `usageLimitWaitAt`. */
    usageLimitRetryAt?: string;
    /** Provider whose limit stopped this run, supplied with usageLimitRetryAt. */
    usageLimitProvider?: string;
    /** Artifacts the chat saved (write_artifact), newest first. */
    artifacts?: SandboxChatArtifact[];
    /** When its first run started (the chat's record is made then). */
    startedAt?: string;
}

/** An artifact a sandbox chat saved, for its thread row's outputs. */
export interface SandboxChatArtifact {
    id: string;
    title: string;
    /** Artifact kind: markdown, code, svg, excalidraw, html or image. */
    kind: string;
    /** When it last changed, ISO. */
    updatedAt?: string;
}

/**
 * What closing a sandbox ("Resolve and close sandbox") would cut short, so the
 * dashboard can ask first: chats still running or queued (they are stopped),
 * chats waiting on an answer (their questions are dropped), and per writable
 * repo, uncommitted changes (saved as a snapshot commit) and commits no pull
 * request carries yet (kept only on the sandbox's branch on its server).
 */
export interface SandboxCloseCheck {
    running: Array<{ processId: string; title?: string; status: string }>;
    waiting: Array<{ processId: string; title?: string; questions: number }>;
    /** `unreadable`: Git cannot read the checkout, so what it holds is unknown (`uncommitted` is then set too). */
    repos: Array<{ name: string; uncommitted: boolean; unpushedCommits: number; unreadable?: boolean }>;
}

/** Body of `POST /api/sandboxes/:id/park`. */
export interface ParkSandboxRequest {
    /** Stop chats still running or queued in the sandbox first; without it a busy sandbox is refused (409). */
    stopChats?: boolean;
}

export interface SandboxInfo {
    id: string;
    title: string;
    status: SandboxStatus;
    /** Hidden workspace id to queue chats into (`sandbox-<id>`). */
    workspaceId: string;
    /** Absolute sandbox folder on the host; the chat's working directory. */
    rootPath: string;
    /** Branch shared by every writable repo. */
    branch: string;
    repos: SandboxRepo[];
    /** Repos not checked out yet that the sandbox can add on demand. */
    available?: SandboxAvailableRepo[];
    origin?: SandboxOrigin;
    createdAt: string;
    updatedAt: string;
    /** Why preparing failed (status `failed`). */
    error?: string;
    /** When the sandbox was parked (status `parked`). */
    parkedAt?: string;
    /** Branches that hold work no merged pull request covers, when it was parked (the sandbox branch is one only if it holds work). */
    keptBranches?: string[];
    /** The create request's retry key, when it had one. */
    requestId?: string;
    /** Checkout size in bytes, measured from Git while preparing. */
    sizeBytes?: number;
    /** Chats in this sandbox; present on list and get responses. */
    chats?: SandboxChat[];
    /** The first chat the create request asked for, once queued or failed. */
    firstChat?: SandboxFirstChat;
    /** Made for one of this server's own projects; works even when hosting for other servers is off. */
    local?: boolean;
    /** The host environment the sandbox uses (see `CreateSandboxRequest.environmentId`). */
    environmentId?: string;
    /** Preparation timings (kept since Dec 2026; absent on older sandboxes). */
    startup?: SandboxStartup;
    /**
     * Commits on its branches that no remote branch has, as last counted (when
     * a turn ended, when it was parked, after a push); absent or 0 when none or
     * when its pull request merged. Listing reads it and starts no git process.
     */
    unpushedCommits?: number;
}

export interface SandboxCapabilities {
    /** Whether this server hosts sandboxes (`sandboxes.hostEnabled`). */
    enabled: boolean;
    /** Maximum sandboxes that may exist at once. */
    maxSandboxes: number;
    /** Sandboxes that exist now (not removed). */
    activeSandboxes: number;
    /** Default per-repo maximum. */
    maxPerRepo: number;
    /** Folder sandboxes are made in (`sandboxes.location` resolved). */
    location: string;
    /** Free bytes on the disk holding `location`; absent when it can't be read. */
    freeBytes?: number;
    /** Free space a new sandbox must leave (`sandboxes.minFreeGb`). */
    minFreeBytes: number;
}

/** Can this server clone from a Git host with its own sign-in. */
export interface SandboxHostAuth {
    /** Lowercased host, e.g. `github.com` or `dev.azure.com`. */
    host: string;
    ok: boolean;
    /**
     * Which sign-in it uses: `account` (a connected account in Settings >
     * Accounts), `az` (the active Azure CLI account), or `git` (the machine's
     * own Git credentials). `gh` is from servers before connected accounts.
     */
    how?: 'account' | 'gh' | 'az' | 'git';
}

/**
 * `GET /api/sandboxes/status`: what a caller needs to pick a server for a
 * sandbox (capacity, per-repo usage, disk, warm cache, Git sign-ins).
 */
export interface SandboxManagerStatus {
    version: 1;
    /** `ok`, or why a new sandbox would be refused now. */
    state: 'ok' | 'full' | 'low-disk' | 'hosting-off';
    /** Whether this server hosts sandboxes for other servers. */
    enabled: boolean;
    capacity: {
        max: number;
        /** Sandboxes taking a slot (preparing, ready, failed). */
        active: number;
        preparing: number;
        /** Parked sandboxes take no slot. */
        parked: number;
    };
    perRepo: {
        default: number;
        /** Repos with at least one sandbox: `host/owner/repo`, how many take a slot, its limit. */
        usage: Array<{ repo: string; active: number; limit: number }>;
    };
    disk: {
        location: string;
        freeBytes?: number;
        minFreeBytes: number;
        /** Bytes the shared clones take. */
        cacheBytes: number;
    };
    /** Shared clones on disk (`host/owner/repo`) and when each was last fetched. A warm cache makes a server faster to start on. */
    cachedRepos: Array<{ repo: string; lastFetchAt?: string }>;
    /** Sign-in state for each host in the cache, plus github.com and dev.azure.com. */
    auth: SandboxHostAuth[];
    /** The machine's live load; absent from older servers. */
    host?: SandboxHostLoad;
    /** On-host disk warning settings and the largest sandboxes with known measurements. */
    diskWarnings?: {
        enabled: boolean;
        hostName: string;
        minFreeBytes: number;
        maxSandboxBytes: number;
        lowFree: boolean;
        largest: Array<{ id: string; title: string; sizeBytes: number; measuredAt: string; processId?: string }>;
    };
}

/**
 * How loaded the machine running the sandboxes is, so a caller does not stack
 * heavy (build/compile) threads on a small machine. It has no room for
 * another when `busySandboxes >= maxBusy`, or when `availableMemBytes` is
 * known and below `minAvailableMemBytes`.
 */
export interface SandboxHostLoad {
    cpus: number;
    /** 1-minute load average; 0 where the OS has none (Windows). */
    loadAvg1m: number;
    totalMemBytes: number;
    /** Memory available to new work; absent where the OS reports no usable figure (macOS). */
    availableMemBytes?: number;
    /** Sandboxes preparing, or with a chat queued or running. */
    busySandboxes: number;
    /** Busy sandboxes at which there is no room for another (`sandboxes.maxBusy`, 0 = half the CPUs, at least 1). */
    maxBusy: number;
    /** Available memory below which there is no room (`sandboxes.minFreeMemoryGb`); 0 = no memory check. */
    minAvailableMemBytes: number;
}

/** One sandbox on a machine as the Admin > Sandboxes table shows it: what made it and what runs in it. */
export interface SandboxOverviewRow {
    id: string;
    title: string;
    status: SandboxStatus;
    branch: string;
    /** Folder names of the repos checked out. */
    repos: string[];
    /** Repos it can still add on demand. */
    availableRepos?: string[];
    /** Who made it: this server's own project, or another server (and its project). */
    usedBy: {
        local: boolean;
        /** Requesting server's identity; absent for a sandbox with no origin. */
        server?: string;
        /** That server's label in this server's Remote Servers list, when it is registered. */
        serverLabel?: string;
        projectId?: string;
        /** Project name, known for this server's own projects. */
        projectName?: string;
    };
    chats: SandboxChat[];
    pullRequests?: Array<{ name: string; url: string }>;
    sizeBytes?: number;
    /** Real allocated disk use from the most recent scan; absent when unknown. */
    measuredSizeBytes?: number;
    /** When the allocated size was measured (or measurement attempted). */
    measuredAt?: string;
    createdAt: string;
    /** Latest chat activity, else the sandbox's own last change. */
    activityAt: string;
    parkedAt?: string;
    error?: string;
    /** Preparation timings, when kept. */
    startup?: SandboxStartup;
}

/** `GET /api/sandboxes/overview`: every sandbox on this machine, newest activity first. Answers with hosting off. */
export interface SandboxOverviewResponse {
    sandboxes: SandboxOverviewRow[];
}

export interface SandboxListResponse {
    sandboxes: SandboxInfo[];
}

export interface SandboxResponse {
    sandbox: SandboxInfo;
}

// ── Local side: a project whose chats run on a remote ─────────────────────────

/** `ProjectRunOn.serverId` for a sandbox on this server rather than on a remote. */
export { LOCAL_SANDBOX_SERVER_ID } from '../generated-reference-types';

/**
 * Where a local project's new chats run (`group.json` `runOn`). Absent = in the
 * project folder on this server, editing the member folders directly.
 */
export interface ProjectRunOn {
    /** Remote server registry id, or {@link LOCAL_SANDBOX_SERVER_ID} for a sandbox on this server. */
    serverId: string;
}

/**
 * How a project prepares one repo's fresh sandbox (`group.json`
 * `sandboxSetup`, keyed by member workspace id).
 */
export interface ProjectSandboxSetup {
    /** Run in the worktree before the first turn, on any host. */
    command?: string;
    /**
     * Git-ignored files or folders to copy from the project's own folder,
     * e.g. `.env*`. A pattern without `/` matches at any depth. Local
     * sandboxes only: a remote can't read this computer's files.
     */
    copy?: string[];
}

/**
 * State of a project chat started on a remote:
 * - `preparing`: the remote is making the sandbox; the first message waits here.
 * - `started`: the chat was queued on the remote (`processId` set).
 * - `failed`: the sandbox or the chat could not be started (`error`).
 * - `uncertain`: the remote did not confirm the chat; check it before retrying.
 */
export type RemoteProjectChatState = 'preparing' | 'started' | 'failed' | 'uncertain';

/**
 * Reporting a thread's finished runs back to the chat that started it:
 * `watching` until its next run finishes, `reported` once that result reached
 * the chat, `suppressed` when a routine empty follow-up had no user-facing
 * update, `failed` when reporting could not complete (with `reason`), and
 * `stopped` once the thread is gone or resolved.
 */
export interface RemoteProjectChatReport {
    state: 'watching' | 'reported' | 'suppressed' | 'failed' | 'stopped';
    /** When the last result was handled. */
    reportedAt?: string;
    reason?: string;
}

/** A local project's link to a chat it started in a remote sandbox. */
export interface RemoteProjectChat {
    id: string;
    projectId: string;
    serverId: string;
    /** Remote server's display name when listed. */
    serverLabel?: string;
    sandboxId: string;
    /** Remote workspace (`sandbox-<id>`) the chat runs in. */
    workspaceId: string;
    title: string;
    state: RemoteProjectChatState;
    /** Remote process id once started. */
    processId?: string;
    error?: string;
    /** Bounded first-message omission counts; never local file paths or read errors. */
    attachmentWarning?: string;
    /** Auto-detected skill sources omitted from the remote snapshot. */
    skillSnapshotWarning?: string;
    createdAt: string;
    updatedAt: string;
    /** Live fields from the remote when it answered the last listing. */
    online?: boolean;
    /** Remote server's URL as this server reaches it; set while online. */
    baseUrl?: string;
    branch?: string;
    /** Branches that hold the work of a parked sandbox, when that is more than `branch` (a chat worked in another worktree). */
    keptBranches?: string[];
    /** Pull requests opened from the sandbox, per repo. */
    pullRequests?: Array<{ name: string; url: string; state?: SandboxPullRequestState }>;
    /** Repos whose setup command failed in the sandbox, with the end of its output. */
    setupFailures?: Array<{ name: string; output?: string }>;
    /** Project repos the sandbox has not checked out yet and can add on demand, by folder name. */
    availableRepos?: string[];
    sandboxStatus?: SandboxStatus;
    chatStatus?: string;
    /** Its server answers that the chat does not exist (lost, for example in a restart). `chatStatus` is `failed` and `error` says why. */
    chatLost?: boolean;
    /** The thread's first message, sent again by "Start again"; set only while `chatLost`. */
    brief?: string;
    /** The linked chat's last activity, from the remote's live listing. */
    activityAt?: string;
    /** The linked chat's unanswered ask-user questions (waiting on the user). */
    pendingAskUserCount?: number;
    /** Open decision cards (request_decision) waiting on the user, whether or not a turn runs. */
    openDecisionCount?: number;
    /** One line on why the chat needs the user besides a question or decision (GitHub refused its push). */
    needsYouNote?: string;
    /** The linked chat's latest run stopped on a usage limit and CoC retries it at this time (ISO). */
    usageLimitRetryAt?: string;
    /** The linked chat's latest reply and live status, for its thread row. */
    lastReplyPreview?: string;
    liveStatus?: string;
    lastOutputAt?: string;
    /** Artifacts the linked chat saved, newest first. */
    artifacts?: SandboxChatArtifact[];
    /** When the linked chat was resolved on its server (e.g. its sandbox was closed), if it has not run since. */
    resolvedAt?: string;
    /** Other chats running in the same sandbox, such as threads the linked chat started. */
    sandboxChats?: SandboxChat[];
    /** The project orchestrator chat that started this thread, when one did. */
    parentProcessId?: string;
    /** Whether the thread's results go back to `parentProcessId` (threads started by a chat only). */
    report?: RemoteProjectChatReport;
    /** Its sandbox's preparation timings, from the host's listing. */
    startup?: SandboxStartup;
    /** How long recording the thread took (making its sandbox record on the host), in ms. */
    recordMs?: number;
    /** When its first message was queued in the ready sandbox. */
    chatQueuedAt?: string;
    /** When its chat's first run started. */
    chatStartedAt?: string;
    /** Commits on its sandbox branches that no remote branch has (see `SandboxInfo.unpushedCommits`). */
    unpushedCommits?: number;
}

export interface StartRemoteProjectChatRequest {
    autoCompact?: AutoCompactSettingsRequest;
    content: string;
    /** Uploaded files carried to the first message on its execution host. */
    attachments?: { name: string; mimeType: string; size: number; dataUrl: string }[];
    mode?: 'ask' | 'autopilot';
    provider?: string;
    model?: string;
    reasoningEffort?: string;
    effortTier?: string;
    /** The user's time zone; a thread a chat starts has that chat's. */
    timeZone?: string;
    title?: string;
    /** Orchestrator chat starting this thread (server-internal callers). */
    parentProcessId?: string;
    /** Repos to check out instead of the project's members: GitHub or Azure DevOps URLs. */
    repos?: SandboxRepoRequest[];
    /** Machine to run on instead of the project's "Run chats on": `local` or a remote server id. */
    serverId?: string;
    /** Images (`img_…` ids) from the `parentProcessId` chat to attach to the first message. */
    imageIds?: string[];
    /** Project repo (workspace id) to check out first (server-internal callers). */
    mainWorkspaceId?: string;
}

export interface RemoteProjectChatsResponse {
    chats: RemoteProjectChat[];
}

export interface RemoteProjectChatResponse {
    chat: RemoteProjectChat;
}
