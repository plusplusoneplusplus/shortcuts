/**
 * Chats bound to a commit or a pull request, and the chat modes of a queue
 * snapshot, in the process database (`rust/core/src/store/chat_bindings.rs`,
 * `job_modes.rs`). Every call is synchronous on the writer connection, so it
 * joins an enclosing `db.transaction`.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice this capability requires. */
export interface NativeChatBindingsAddon {
    NativeChatBindings: typeof Bindings.NativeChatBindings;
    queueChatJobModes: typeof Bindings.queueChatJobModes;
}

const EXPORTS: readonly (keyof NativeChatBindingsAddon)[] = ['NativeChatBindings', 'queueChatJobModes'];

let cached: NativeChatBindingsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeChatBindings(): NativeChatBindingsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (addon && EXPORTS.every(name => typeof addon[name] === 'function')) {
        return (cached = addon as unknown as NativeChatBindingsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the chat bindings capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** A single binding entry. taskId is the process/task ID of the chat conversation. */
export interface ChatBinding {
    taskId: string;
    /** ISO-8601 timestamp of when the binding was created. */
    createdAt: string;
}

/** Bindings by commit hash or pull request id. */
export type ChatBindings = Record<string, ChatBinding>;

function toBindings(rows: Bindings.NativeChatBinding[]): ChatBindings {
    return Object.fromEntries(rows.map(({ key, taskId, createdAt }) => [key, { taskId, createdAt }]));
}

function open(database: NativeDatabase, boundTo: 'commit' | 'pullRequest'): Bindings.NativeChatBindings {
    return observed(new (loadNativeChatBindings().NativeChatBindings)(nativeDatabaseHandle(database), boundTo), 'chatBindings');
}

/** The chats bound to commits: one per workspace and full commit hash. */
export class CommitChatBindingStore {
    private readonly native: Bindings.NativeChatBindings;

    constructor(database: NativeDatabase) {
        this.native = open(database, 'commit');
    }

    /** Every binding of a workspace. */
    load(workspaceId: string): ChatBindings {
        return withSqliteError(() => toBindings(this.native.list(workspaceId)));
    }

    get(workspaceId: string, commitHash: string): ChatBinding | undefined {
        const row = withSqliteError(() => this.native.get(workspaceId, commitHash));
        return row ? { taskId: row.taskId, createdAt: row.createdAt } : undefined;
    }

    /** Bind a commit to a chat, replacing the binding it had. */
    bind(workspaceId: string, commitHash: string, taskId: string): void {
        withSqliteError(() => this.native.bind(workspaceId, commitHash, taskId, new Date().toISOString()));
    }

    /** Whether there was a binding. */
    unbind(workspaceId: string, commitHash: string): boolean {
        return withSqliteError(() => this.native.unbind(workspaceId, commitHash));
    }

    /**
     * An amend or rebase changed a commit's hash: move its binding, replacing
     * one at the new hash. Whether there was one to move.
     */
    rebind(workspaceId: string, oldHash: string, newHash: string): boolean {
        return withSqliteError(() => this.native.rebind(workspaceId, oldHash, newHash));
    }
}

/**
 * The chats bound to pull requests: one per origin scope and pull request id.
 * Each call first moves the rows of `legacyScopeIds` (older workspace scopes)
 * into the scope: the newest binding per pull request wins among them, and one
 * already in the scope stays.
 */
export class PullRequestChatBindingStore {
    private readonly native: Bindings.NativeChatBindings;

    constructor(database: NativeDatabase) {
        this.native = open(database, 'pullRequest');
    }

    private in<T>(scopeId: string, legacyScopeIds: readonly string[], call: () => T): T {
        return withSqliteError(() => {
            if (legacyScopeIds.length) this.native.migrate(scopeId, [...legacyScopeIds]);
            return call();
        });
    }

    /** Every binding of a scope. */
    list(scopeId: string, legacyScopeIds: readonly string[] = []): ChatBindings {
        return this.in(scopeId, legacyScopeIds, () => toBindings(this.native.list(scopeId)));
    }

    /** The bindings of a scope to one chat, i.e. the pull requests it created. */
    listByTaskId(scopeId: string, taskId: string, legacyScopeIds: readonly string[] = []): ChatBindings {
        return this.in(scopeId, legacyScopeIds, () => toBindings(this.native.listByTask(scopeId, taskId)));
    }

    get(scopeId: string, prId: string, legacyScopeIds: readonly string[] = []): ChatBinding | undefined {
        const row = this.in(scopeId, legacyScopeIds, () => this.native.get(scopeId, prId));
        return row ? { taskId: row.taskId, createdAt: row.createdAt } : undefined;
    }

    /** Bind a pull request to a chat, replacing the binding it had. */
    bind(scopeId: string, prId: string, taskId: string, legacyScopeIds: readonly string[] = []): void {
        this.in(scopeId, legacyScopeIds, () => this.native.bind(scopeId, prId, taskId, new Date().toISOString()));
    }

    /** Whether there was a binding. */
    unbind(scopeId: string, prId: string, legacyScopeIds: readonly string[] = []): boolean {
        return this.in(scopeId, legacyScopeIds, () => this.native.unbind(scopeId, prId));
    }
}

export type QueueChatJob = Bindings.QueueChatJob;

/**
 * The mode of each chat job, in order, read without the chats' messages;
 * `null` when it is unknown. A stored chat wins over the job's own mode, and
 * one of another workspace answers nothing.
 */
export function queueChatJobModes(database: NativeDatabase | undefined, jobs: QueueChatJob[]): Array<'ask' | 'autopilot' | 'ralph' | null> {
    return withSqliteError(() => loadNativeChatBindings().queueChatJobModes(database && nativeDatabaseHandle(database), jobs));
}
