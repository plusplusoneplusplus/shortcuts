import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError } from '@connectrpc/connect';
import type { NotesMirrorSchema } from '../gen/coc/v1/git_pb';

type Mirror = MessageInitShape<typeof NotesMirrorSchema>;

/**
 * GitService notes mirrors on the mock: only My Work has one, already set up
 * with a remote and synced once; a sync-now stamps a new sync time.
 */
export function createMockNotesMirror() {
    let lastSync = new Date(Date.now() - 5 * 60_000);
    const check = (repoId: string) => {
        if (!repoId.trim()) {throw new ConnectError('repo_id is required', Code.InvalidArgument);}
        if (repoId !== 'my_work') {throw new ConnectError('Sync not available for this workspace', Code.NotFound);}
    };
    const mirror = (): Mirror => ({ enabled: true, inProgress: false, lastSyncTime: timestampFromDate(lastSync) });
    return {
        get(repoId: string): Mirror {
            check(repoId);
            return mirror();
        },
        sync(repoId: string): Mirror {
            check(repoId);
            lastSync = new Date();
            return mirror();
        },
    };
}
