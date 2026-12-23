import type { WorkspaceInfo } from '@plusplusoneplusplus/forge';
import type { NoteRootRequest } from '@plusplusoneplusplus/coc-native';
import { readRepoPreferences } from '../preferences-handler';

/** What coc-native needs to resolve the notes root a request names (none, or "" = default). */
export function noteRootRequest(dataDir: string, ws: WorkspaceInfo, root: string | null | undefined): NoteRootRequest {
    return {
        dataDir,
        workspaceId: ws.id,
        workspaceRoot: ws.rootPath,
        root: root ?? undefined,
        additionalRoots: readRepoPreferences(dataDir, ws.id).additionalNotesRoots,
    };
}
