/**
 * Git kernel for the notes sync engine.
 *
 * Every Git command the engine runs, and every rule for reading Git's answer,
 * lives in the native addon (`coc-native`'s `runSyncGit`, pinned to the
 * TypeScript it replaced). This class names the operations for the engine and
 * logs what they did. A missing or stale addon throws `NativeAddonLoadError`
 * before any command runs, so it can never pass for a git answer — which
 * matters most for {@link SyncGitRepository.isUsable}, where `false` deletes
 * the mirror and re-clones it.
 *
 * The mirror is a directory this server owns under its own data dir, so it is
 * always on the host filesystem; the commands take `execGitAsync`'s route.
 */

import { runSyncGit } from '@plusplusoneplusplus/coc-native';
import type { NativeSyncGitOp } from '@plusplusoneplusplus/coc-native';
import type { SyncLogger } from './sync-types';

/**
 * A workspace's sync mirror, exposing the exact Git operations the sync engine
 * needs. Every command addresses `this.dir` as its repository. A failed
 * command rejects with `git <args> failed: <stderr>`.
 */
export class SyncGitRepository {
    constructor(
        private readonly dir: string,
        private readonly logger: SyncLogger,
    ) {}

    private run(op: NativeSyncGitOp) {
        return runSyncGit(this.dir, op);
    }

    /** A worktree whose every ref resolves (an unborn HEAD is healthy). */
    async isUsable(): Promise<boolean> {
        return (await this.run({ op: 'isUsable' })).flag === true;
    }

    /** Point `origin` at `gitRemote`: reset a drifted URL, or add the remote. */
    async ensureRemote(gitRemote: string): Promise<void> {
        const { remoteChange } = await this.run({ op: 'ensureRemote', remote: gitRemote });
        if (remoteChange === 'updated') this.logger.info('Updated sync repo remote URL');
    }

    /**
     * Clone `gitRemote` into this (empty) directory. Every failure throws and
     * must be retried, never fall back to `git init`.
     */
    async clone(gitRemote: string): Promise<void> {
        await this.run({ op: 'clone', remote: gitRemote });
        this.logger.info('Cloned sync repo');
    }

    /** Whether the remote has any commits; unreachable reads as false. */
    async hasRemoteCommits(): Promise<boolean> {
        return (await this.run({ op: 'hasRemoteCommits' })).flag === true;
    }

    /** Whether the remote's HEAD differs from the mirror's (`ls-remote`, no fetch). */
    async hasRemoteChanges(): Promise<boolean> {
        return (await this.run({ op: 'hasRemoteChanges' })).flag === true;
    }

    /** Stage everything except the ignored names; whether anything is staged. */
    async stageAll(ignore: ReadonlySet<string>): Promise<boolean> {
        return (await this.run({ op: 'stageAll', ignore: [...ignore] })).flag === true;
    }

    /** Commit the staged tree with `message`. */
    async commit(message: string): Promise<void> {
        await this.run({ op: 'commit', message });
    }

    /**
     * Pull `origin/HEAD`, reporting whether the merge left conflicts (read off
     * the index). False with nothing pulled when the remote is empty or
     * unreachable; throws for any other failure (e.g. unrelated histories).
     */
    async pull(): Promise<boolean> {
        const conflicts = (await this.run({ op: 'pull' })).flag === true;
        if (conflicts) this.logger.warn('Merge conflicts detected');
        return conflicts;
    }

    /** Push the current HEAD to `origin`, setting upstream. Throws on failure. */
    async push(): Promise<void> {
        await this.run({ op: 'push' });
    }

    /** Push a single tag ref to `origin`. Throws on failure. */
    async pushTag(tag: string): Promise<void> {
        await this.run({ op: 'pushTag', name: tag });
    }

    /** Create a lightweight tag `name` pointing at `ref`. */
    async tag(name: string, ref: string): Promise<void> {
        await this.run({ op: 'tag', name, rev: ref });
    }

    /** SHA of the current HEAD. */
    async headSha(): Promise<string> {
        return (await this.run({ op: 'headSha' })).text ?? '';
    }

    /** Fetch `origin/HEAD` and return the fetched tip's SHA. */
    async fetchHeadSha(): Promise<string> {
        return (await this.run({ op: 'fetchHeadSha' })).text ?? '';
    }

    /**
     * Read a commit's full tree into memory as bytes, keyed by POSIX path.
     * Paths with an ignored segment are left out; a listed path that is not a
     * blob (a gitlink) throws rather than read as a deletion.
     */
    async readTree(ref: string, ignore: ReadonlySet<string>): Promise<Map<string, Buffer>> {
        const { tree } = await this.run({ op: 'readTree', rev: ref, ignore: [...ignore] });
        return new Map((tree ?? []).map(f => [f.path, f.bytes]));
    }

    /** The branch the remote's HEAD points at, or null when it can't be read. */
    async defaultBranch(): Promise<string | null> {
        return (await this.run({ op: 'defaultBranch' })).text ?? null;
    }

    /** Point HEAD at `refs/heads/<branch>` without touching the working tree. */
    async setHeadToBranch(branch: string): Promise<void> {
        await this.run({ op: 'setHeadToBranch', branch });
    }

    /** Move the current branch to `ref` and load its tree into the index. */
    async resetMixed(ref: string): Promise<void> {
        await this.run({ op: 'resetMixed', rev: ref });
    }

    /** Paths git reports as conflicted after a merge (UU/AA/DU/UD). */
    async conflictedFiles(): Promise<string[]> {
        return (await this.run({ op: 'conflictedFiles' })).files ?? [];
    }

    /** Stage a single path. */
    async add(file: string): Promise<void> {
        await this.run({ op: 'add', file });
    }

    /** Take the remote ("theirs") side of a conflicted path and stage it. */
    async checkoutTheirs(file: string): Promise<void> {
        await this.run({ op: 'checkoutTheirs', file });
    }
}
