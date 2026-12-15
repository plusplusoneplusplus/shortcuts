import { parseRemoteCloneKey } from './cloneIdentity';

/**
 * Canonical ids for the client-side virtual scopes (My Work).
 *
 * Kept in a small pure module so low-level modules — e.g. the AppContext
 * reducer, which cannot import `MyWorkView` without a cycle (those
 * views import `useApp` from AppContext) — can test whether a selection is a
 * virtual scope. `MyWorkView` re-exports these ids so there is a
 * single source of truth.
 */

export const MY_WORK_WORKSPACE_ID = 'my_work';
/** The retired My Life workspace: old installs still have it, so keep it hidden. */
const RETIRED_MY_LIFE_WORKSPACE_ID = 'my_life';

export const VIRTUAL_WORKSPACE_IDS: ReadonlySet<string> = new Set([
    MY_WORK_WORKSPACE_ID,
    RETIRED_MY_LIFE_WORKSPACE_ID,
]);

/** True when the id is one of the virtual scopes (My Work). */
export function isVirtualWorkspaceId(id: string | null | undefined): boolean {
    return typeof id === 'string' && VIRTUAL_WORKSPACE_IDS.has(id);
}

/**
 * The server mints `group-<slug>` ids; remote selections wrap that id in a
 * server-qualified clone key. Both are recognized without a registry lookup.
 */
export const REPO_GROUP_WORKSPACE_ID_PREFIX = 'group-';

const REPO_GROUP_ID_PATTERN = /^group-[a-z0-9][a-z0-9-]*$/;

/** True when the id names a repo-group virtual workspace. */
export function isRepoGroupWorkspaceId(id: string | null | undefined): boolean {
    if (typeof id !== 'string') return false;
    return REPO_GROUP_ID_PATTERN.test(parseRemoteCloneKey(id)?.workspaceId ?? id);
}

/** The server mints `sandbox-<id>` for a sandbox's hidden workspace (local or on a remote server). */
export const SANDBOX_WORKSPACE_ID_PREFIX = 'sandbox-';

/**
 * True when the id names a sandbox's hidden workspace. Those are never in the
 * dashboard's workspace list, so their root is only known to the server.
 */
export function isSandboxWorkspaceId(id: string | null | undefined): boolean {
    if (typeof id !== 'string') return false;
    return (parseRemoteCloneKey(id)?.workspaceId ?? id).startsWith(SANDBOX_WORKSPACE_ID_PREFIX);
}
