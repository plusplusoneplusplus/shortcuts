/**
 * Repo sandboxes: a CoC server hosting throwaway worktree sets for repo URLs
 * on behalf of another CoC server's project.
 *
 * The host keeps one shared clone per repo URL and, per sandbox, one worktree
 * per repo on a fresh `coc/<slug>-<8hex>` branch under a single sandbox folder.
 * The sandbox folder is registered as a hidden workspace, so chats queued with
 * its `workspaceId` run there with the normal queue and process store.
 */

/** Lifecycle of a sandbox on the host. */
export type SandboxStatus = 'preparing' | 'ready' | 'failed' | 'removed';

/** One repo requested for a sandbox. */
export interface SandboxRepoRequest {
    /** Clone URL: `https://`, `ssh://` or scp-style `git@host:owner/repo`. */
    url: string;
    /** Branch, tag or commit to start from. Defaults to the remote's default branch. */
    baseRef?: string;
    /** Check out detached for reading only; no branch is created. */
    readOnly?: boolean;
}

/** Who asked for a sandbox. Informational: used to list a project's sandboxes, grants nothing. */
export interface SandboxOrigin {
    /** Durable identity of the requesting CoC server. */
    server: string;
    /** Requesting project (repo group) id on that server. */
    project?: string;
}

export interface CreateSandboxRequest {
    repos: SandboxRepoRequest[];
    /** Chat or task title; used for the branch slug and the workspace name. */
    title?: string;
    origin?: SandboxOrigin;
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
}

/** A sandbox chat, as listed by the host. */
export interface SandboxChat {
    processId: string;
    title?: string;
    status: string;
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
    origin?: SandboxOrigin;
    createdAt: string;
    updatedAt: string;
    /** Why preparing failed (status `failed`). */
    error?: string;
    /** Chats in this sandbox; present on list and get responses. */
    chats?: SandboxChat[];
}

export interface SandboxCapabilities {
    /** Whether this server hosts sandboxes (`sandboxes.hostEnabled`). */
    enabled: boolean;
    /** Maximum sandboxes that may exist at once. */
    maxSandboxes: number;
    /** Sandboxes that exist now (not removed). */
    activeSandboxes: number;
}

export interface SandboxListResponse {
    sandboxes: SandboxInfo[];
}

export interface SandboxResponse {
    sandbox: SandboxInfo;
}
