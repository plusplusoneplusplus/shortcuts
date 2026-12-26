/**
 * FileService.RunCanvas's `open_extension`: opens a Copilot extension's canvas
 * in the chat it belongs to. The extensions run in this server; the rest of
 * FileService is coc-server's (`rust/server/src/services/file_service.rs`).
 */
import type { MessageInitShape } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import { Code, ConnectError, type HandlerContext } from '@connectrpc/connect';
import {
    DocumentKind, FileSchema, encodeDocumentId, parseDocumentId, type RunCanvasRequest, type RunCanvasResponseSchema,
} from '@plusplusoneplusplus/coc-api';
import { getProcessInfo, type ProcessStore } from '@plusplusoneplusplus/forge';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { artifactKindOf } from '../artifacts/artifact-types';
import { isArtifactCanvasType, isValidCanvasId, type CanvasRecord } from '../canvas/canvas-store';
import { CanvasExtensionOpError, type CanvasExtensionOps, type OpenedCanvasExtension } from '../canvas-extensions/canvas-extension-ops';
import { isRepoGroupWorkspaceId } from '../workspaces/repo-group-workspace';

export interface OpenExtensionCanvasDeps {
    store: Pick<ProcessStore, 'getProcess' | 'getProcessInfo'>;
    canvasExtensions: Pick<CanvasExtensionOps, 'reopen' | 'openByKey'>;
}

/** Formats a phone can edit as text. */
const EDITABLE_FORMATS = new Set(['markdown', 'code', 'svg', 'html']);

function fileOf(r: CanvasRecord): MessageInitShape<typeof FileSchema> {
    const format = artifactKindOf(r) ?? r.type;
    const isProject = isRepoGroupWorkspaceId(r.workspaceId);
    return {
        path: encodeDocumentId({ kind: 'artifact', workspaceId: r.workspaceId, artifactId: r.id }),
        name: r.title, revision: String(r.revision), updatedAt: timestampFromDate(new Date(r.updatedAt)),
        document: {
            kind: isArtifactCanvasType(r.type) ? DocumentKind.ARTIFACT : DocumentKind.CANVAS,
            format, language: r.language ?? '', mimeType: r.mimeType ?? '',
            projectId: isProject ? r.workspaceId : '',
            repoId: !isProject && r.workspaceId !== GLOBAL_WORKSPACE_ID ? r.workspaceId : '',
            chatId: r.processId ?? '', createdAt: timestampFromDate(new Date(r.createdAt)), lastEditor: r.lastEditor ?? '',
            editable: EDITABLE_FORMATS.has(format),
        },
    };
}

/** Answers `open_extension`; `undefined` for a Kusto run, which is coc-server's. */
export function openExtensionCanvas({ store, canvasExtensions }: OpenExtensionCanvasDeps) {
    async function open(req: RunCanvasRequest, reload: boolean, extensionKey: string, signal: AbortSignal): Promise<OpenedCanvasExtension> {
        if (req.path) {
            const ref = parseDocumentId(req.path);
            if (!ref) {throw new ConnectError(`document ${req.path} not found`, Code.NotFound);}
            if (!isValidCanvasId(ref.artifactId)) {throw new ConnectError('Invalid canvas ID', Code.InvalidArgument);}
            return canvasExtensions.reopen(ref.workspaceId, ref.artifactId, { reload, signal });
        }
        const chatId = req.root?.name ?? '';
        if (!chatId || !extensionKey) {throw new ConnectError('path, or root.name (a chat) and extension_key, required', Code.InvalidArgument);}
        const workspaceId = (await getProcessInfo(store, chatId))?.metadata?.workspaceId;
        if (typeof workspaceId !== 'string') {throw new ConnectError(`chat ${chatId} not found`, Code.NotFound);}
        return canvasExtensions.openByKey(workspaceId, chatId, extensionKey);
    }

    return async (req: RunCanvasRequest, context: Pick<HandlerContext, 'signal'>): Promise<MessageInitShape<typeof RunCanvasResponseSchema> | undefined> => {
        if (req.op.case !== 'openExtension') {return undefined;}
        try {
            const opened = await open(req, req.op.value.reload, req.op.value.extensionKey, context.signal);
            return {
                file: fileOf(opened.canvas), url: opened.url ?? '', embed: opened.embed,
                instanceId: opened.instanceId, extensionKey: opened.extensionKey,
            };
        } catch (error) {
            if (error instanceof CanvasExtensionOpError) {
                throw new ConnectError(error.message, error.kind === 'failed' ? Code.FailedPrecondition : Code.NotFound);
            }
            throw error;
        }
    };
}
