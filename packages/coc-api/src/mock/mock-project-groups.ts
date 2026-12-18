import { clone, create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { RepoSchema, ThreadMarkSchema, ThreadPinSchema, type Project, type Repo } from '../gen/coc/v1/project_pb';

/**
 * The project settings the old repo-group REST routes carried, on the mock:
 * per-repo notes and read-only flags, sandbox setup, thread marks and the
 * adopted time. The mock has no exclusive-writer setting, so ListRepos `access`
 * always answers "off".
 */

/** A project's repos for CreateProject: known repos with the per-repo patches applied. */
export function mockCreateProjectRepos(repoIds: readonly string[], patches: readonly Repo[], known: readonly Repo[]): Repo[] {
    return repoIds.map(id => {
        const repo = clone(RepoSchema, known.find(r => r.id === id) ?? create(RepoSchema, { id, name: id, missing: true, missingReason: 'workspace-removed' }));
        const patch = patches.find(p => p.id === id);
        repo.description = patch?.description ?? '';
        repo.readOnly = patch?.readOnly ?? false;
        return repo;
    });
}

/**
 * Apply UpdateProject's repos, sandbox_setup, thread_marks, pinned_threads,
 * adopted_at and member_chats_in_repos to `target` (`before` is the project as it was).
 * Returns the mask paths it handled.
 */
export function applyMockProjectGroupMask(target: Project, before: Project, input: Project, paths: readonly string[], known: readonly Repo[]): string[] {
    const handled: string[] = [];
    const has = (p: string) => paths.includes(p);
    if (has('repos')) {
        target.repos = input.repos.map(r => {
            const previous = before.repos.find(p => p.id === r.id);
            const repo = clone(RepoSchema, previous ?? known.find(k => k.id === r.id) ?? create(RepoSchema, { id: r.id, name: r.id, missing: true, missingReason: 'workspace-removed' }));
            repo.description = r.description ?? previous?.description ?? '';
            repo.readOnly = r.readOnly ?? previous?.readOnly ?? false;
            return repo;
        });
        handled.push('repos');
    }
    if (has('sandbox_setup')) {
        const next = { ...before.sandboxSetup };
        for (const [repoId, setup] of Object.entries(input.sandboxSetup)) {
            if (setup.command || setup.copy.length) {next[repoId] = setup;} else {delete next[repoId];}
        }
        target.sandboxSetup = next;
        handled.push('sandbox_setup');
    }
    const now = timestampFromDate(new Date());
    if (has('thread_marks')) {
        target.threadMarks = { ...before.threadMarks };
        for (const [threadId, mark] of Object.entries(input.threadMarks)) {
            target.threadMarks[threadId] = create(ThreadMarkSchema, { resolved: mark.resolved, markedAt: now });
        }
        handled.push('thread_marks');
    }
    if (has('pinned_threads')) {
        // A set pinned_at pins (keeping an earlier pin's time), an unset one unpins.
        target.pinnedThreads = { ...before.pinnedThreads };
        for (const [threadId, pin] of Object.entries(input.pinnedThreads)) {
            if (!pin.pinnedAt) {delete target.pinnedThreads[threadId];} else if (!target.pinnedThreads[threadId]) {target.pinnedThreads[threadId] = create(ThreadPinSchema, { pinnedAt: now });}
        }
        handled.push('pinned_threads');
    }
    if (has('adopted_at') || (has('thread_marks') && Object.keys(input.threadMarks).length > 0)) {
        target.adoptedAt = before.adoptedAt ?? now;
        if (has('adopted_at')) {handled.push('adopted_at');}
    }
    if (has('member_chats_in_repos')) {
        target.memberChatsInRepos = input.memberChatsInRepos;
        handled.push('member_chats_in_repos');
    }
    return handled;
}
