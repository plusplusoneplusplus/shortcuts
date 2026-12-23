/**
 * The git worktrees CoC makes for isolated runs, run natively
 * (`rust/core/src/worktrees.rs`): records in the shared database, checkouts
 * under `<dataDir>/repos/<workspaceId>/git-worktrees/`.
 */

import { logGitService } from './branch-service';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';
import { readAnswer } from './workspace-answer';

let cached: typeof Bindings.NativeWorktrees | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeWorktrees(): typeof Bindings.NativeWorktrees {
    if (cached) return cached;
    const addon = loadNativeAddon() as Partial<typeof Bindings> | null;
    if (typeof addon?.NativeWorktrees === 'function') return (cached = addon.NativeWorktrees);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the worktrees capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** One worktree, as coc-shared's `WorktreeMetadata` describes it. */
export interface WorktreeRecord {
    id: string;
    workspaceId: string;
    path: string;
    branch: string;
    baseRef?: string;
    baseSha: string;
    createdAt: string;
    sourceDirty: boolean;
    sourceDirtyWarning?: string;
    processId?: string;
    ralphSessionId?: string;
    status: 'active' | 'cleaned';
    cleanedAt?: string;
}

export interface CreateWorktreeInput {
    workspaceId: string;
    /** The run's id (session or task): names the folder and the record. */
    runId: string;
    /** Branch, tag or SHA to start from; the current `HEAD` when empty. */
    baseRef?: string;
    /** Text the branch name is made from. */
    slug?: string;
    processId?: string;
    ralphSessionId?: string;
}

/** A refused operation; `status` is the HTTP status it answers. */
export class WorktreeError extends Error {
    constructor(public readonly status: number, message: string) {
        super(message);
    }
}

function read<T>(json: string): T {
    return readAnswer<T>(json, ({ kind, message, status }) => kind === 'worktree' ? new WorktreeError(status ?? 500, message) : undefined);
}

export class GitWorktrees {
    private readonly handle: Bindings.NativeWorktrees;

    constructor(db: NativeDatabase, dataDir: string) {
        this.handle = withSqliteError(() => new (loadNativeWorktrees())(nativeDatabaseHandle(db), dataDir));
    }

    /** A workspace's worktrees, newest first. */
    list(workspaceId: string): WorktreeRecord[] {
        return read(this.handle.list(workspaceId));
    }

    /**
     * Makes a worktree of the repo at `repoRoot` on a branch of its own. A
     * folder that is no git repo or a base that names no commit throws before
     * anything is made.
     */
    async create(repoRoot: string, input: CreateWorktreeInput): Promise<WorktreeRecord> {
        const { worktree, submoduleError } = read<{ worktree: WorktreeRecord; submoduleError?: string }>(
            await this.handle.create(repoRoot, JSON.stringify(input)),
        );
        if (submoduleError) {
            logGitService('Git', `Submodule update failed in ${worktree.path}; continuing without it: ${submoduleError.slice(0, 500)}`, undefined, 'warn');
        }
        return worktree;
    }

    /**
     * Removes a worktree's checkout; its branch stays. Refused while its chat
     * or Ralph session runs, and by git itself when the checkout has changes.
     */
    async remove(workspaceId: string, id: string, repoRoot: string | undefined): Promise<{ worktree: WorktreeRecord; alreadyCleaned: boolean }> {
        return read(await this.handle.remove(workspaceId, id, repoRoot));
    }
}
