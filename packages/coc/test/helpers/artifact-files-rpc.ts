/**
 * FileService over the artifacts roots of a canvas mutation service, served
 * in memory: server suites call the RPCs the dashboard uses (GetFile,
 * ListFiles, CreateFile, UpdateFile, RunCanvas) and assert proto answers and
 * Connect error codes.
 */

import { Code, ConnectError, createClient, createRouterTransport } from '@connectrpc/connect';
import { FileService, RootKind, recordDocumentId } from '@plusplusoneplusplus/coc-api';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { CanvasMutationService } from '../../src/server/canvas/canvas-mutation-service';
import { createArtifactFiles } from '../../src/server/rpc/artifact-files';

/** A FileService client over in-memory artifacts roots on `mutations`. */
export function artifactFilesRpc(mutations: CanvasMutationService, processStore?: ProcessStore) {
    const artifacts = createArtifactFiles({
        store: processStore ?? ({ getProcess: async () => undefined } as unknown as ProcessStore),
        canvases: mutations,
    });
    const { deleteFile: _d, searchFiles: _s, ...served } = artifacts;
    return createClient(FileService, createRouterTransport(router => router.service(FileService, served)));
}

/** The artifacts root of a workspace (or of one chat in it); `{}` addresses records by document path. */
export const artifactsRoot = (workspaceId = '', chatId = '') => ({ kind: RootKind.ARTIFACTS, id: workspaceId, name: chatId });

/** The document path of a record. */
export const recordPath = recordDocumentId;

/** The Connect code a call fails with (throws if it succeeds). */
export async function rpcCode(call: Promise<unknown>): Promise<Code> {
    try {
        await call;
    } catch (error) {
        return ConnectError.from(error).code;
    }
    throw new Error('expected the call to fail');
}

/** The Connect error a call fails with (throws if it succeeds). */
export async function rpcFailure(call: Promise<unknown>): Promise<ConnectError> {
    try {
        await call;
    } catch (error) {
        return ConnectError.from(error);
    }
    throw new Error('expected the call to fail');
}
