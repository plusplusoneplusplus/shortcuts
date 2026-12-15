/**
 * A virtual workspace's notes mirror (My Work's git sync) over
 * GitService.GetNotesMirror / SyncNotesMirror, aimed at the same server (and
 * through the same fetch) as the `CocClient` the caller holds. Answers in the
 * REST-era `SyncStatus` shape.
 */

import { GitService, createNotesMirrorFacade } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import { createRpcClient } from './rpc';

export function notesMirrorApi(client: Pick<CocClient, 'options'>) {
    const { baseUrl, apiBasePath, fetch } = client.options;
    return createNotesMirrorFacade(createRpcClient(GitService, { apiBase: `${baseUrl ?? ''}${apiBasePath ?? '/api'}`, fetch }));
}
