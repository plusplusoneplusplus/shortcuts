/**
 * The repos' git status of the repo lists. `coc-server` keeps it
 * (`rust/server/src/services/repo_status.rs` in coc-native).
 */
import { internalChannel, storeOwner } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';

/** A repo changed: its status is read again. */
export function invalidateGitStatus(repoId: string): void {
    if (storeOwner('git_status') !== 'server') {return;}
    internalChannel().call('git_status', 'invalidate', { repoId })
        .catch(err => getServerLogger().warn({ err, repoId }, 'coc-server did not hear that a repo changed'));
}
