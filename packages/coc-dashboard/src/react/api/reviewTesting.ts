/** Tests of AI reviewers on a repo's past bugs (ReviewTestingService). Only coc-server answers it. */

import type { Client } from '@connectrpc/connect';
import { ReviewTestingService } from '@plusplusoneplusplus/coc-api';
import type { CocClient } from './coc-client';
import { createRpcClient, rpcTargetOf } from './rpc';

export type ReviewTestingRpc = Client<typeof ReviewTestingService>;

export function reviewTestingRpc(client: Pick<CocClient, 'options'>): ReviewTestingRpc {
    return createRpcClient(ReviewTestingService, rpcTargetOf(client));
}
