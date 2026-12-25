/**
 * The repos' git status of the repo lists and which repos the open pages show.
 * `coc-server` keeps both (`rust/server/src/services/repo_status.rs` in
 * coc-native); a server without one has neither.
 */
import { fromJson, type JsonValue } from '@bufbuild/protobuf';
import { RepoGitSchema, type RepoGit } from '@plusplusoneplusplus/coc-api';
import { internalChannel, storeOwner } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';
import { needsRustServer } from '../shared/needs-rust-server';

const kept = (): boolean => storeOwner('git_status') === 'server';

/** A repo changed: its status is read again. */
export function invalidateGitStatus(repoId: string): void {
    if (!kept()) {return;}
    internalChannel().call('git_status', 'invalidate', { repoId })
        .catch(err => getServerLogger().warn({ err, repoId }, 'coc-server did not hear that a repo changed'));
}

/** A page shows `repoId` now, or no repo; answers the repos all pages show. */
export async function reportOpenRepo(clientId: string, repoId: string): Promise<string[]> {
    if (!kept()) {throw needsRustServer('Following the open repos needs');}
    return internalChannel().call<string[]>('git_status', 'open', { clientId, repoId });
}

/** The status of each repo of `ids`; `refresh` has it read them now. */
export async function readRepoGitStatus(ids: string[], refresh: boolean): Promise<Map<string, RepoGit>> {
    if (!kept()) {throw needsRustServer('Git status needs');}
    const read = await internalChannel().call<Record<string, JsonValue>>('git_status', 'read', { ids, refresh });
    return new Map(Object.entries(read).map(([id, git]) => [id, fromJson(RepoGitSchema, git)]));
}
