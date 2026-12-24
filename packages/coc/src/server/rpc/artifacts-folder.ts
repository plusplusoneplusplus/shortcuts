/**
 * ProjectService's GetArtifactsFolder, MoveArtifactsFolder and CancelArtifactsMove: where a project's chats, and its
 * threads on this server, save artifacts. The setting and the moves are coc-native's (`rust/core/src/canvas/`);
 * coc-server answers the same calls in `rust/server/src/services/artifacts_folder.rs`.
 */
import { Code, ConnectError, type Interceptor, type ServiceImpl } from '@connectrpc/connect';
import type { ProjectService } from '@plusplusoneplusplus/coc-api';
import {
    artifactsFolderSettings, cancelArtifactsMove, isArtifactsFolderMissing, isArtifactsMoveRefused, moveArtifactsFolder,
    type ArtifactsFolderSettings,
} from '@plusplusoneplusplus/coc-native';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { readLocalProjectSandboxes } from '../sandboxes/sandbox-service';
import { isRepoGroupWorkspaceId, readRepoGroup } from '../workspaces/repo-group-workspace';

/** A call that needs artifacts whose folder is gone says so, instead of failing as an internal error. */
export const artifactsFolderErrors: Interceptor = next => async req => {
    try {
        return await next(req);
    } catch (error) {
        if (isArtifactsFolderMissing(error)) {throw new ConnectError(error.message, Code.FailedPrecondition);}
        throw error;
    }
};

function toMessage(settings: ArtifactsFolderSettings) {
    const { move } = settings;
    return {
        path: settings.folder, defaultPath: settings.defaultFolder, missingReason: settings.missing,
        artifactCount: settings.artifacts, sizeBytes: BigInt(settings.bytes),
        ...(move ? { move: { path: move.folder, copiedFiles: move.copiedFiles, totalFiles: move.totalFiles, running: move.running, error: move.error } } : {}),
    };
}

export function createArtifactsFolderMethods({ dataDir, store }: { dataDir: string; store: ProcessStore }) {
    function sandboxesOf(projectId: string): string[] {
        if (!isRepoGroupWorkspaceId(projectId) || !readRepoGroup(dataDir, projectId)) {throw new ConnectError(`project ${projectId} not found`, Code.NotFound);}
        return readLocalProjectSandboxes(store, projectId).map(record => record.workspaceId);
    }

    return {
        async getArtifactsFolder({ projectId }) {
            return { folder: toMessage(await artifactsFolderSettings(dataDir, projectId, sandboxesOf(projectId))) };
        },

        async moveArtifactsFolder({ projectId, path, leaveMissing }) {
            const sandboxes = sandboxesOf(projectId);
            try {
                return { folder: toMessage(await moveArtifactsFolder(dataDir, projectId, sandboxes, path, leaveMissing)) };
            } catch (error) {
                if (isArtifactsMoveRefused(error)) {throw new ConnectError(error.message, Code.InvalidArgument);}
                throw error;
            }
        },

        cancelArtifactsMove({ projectId }) {
            sandboxesOf(projectId);
            cancelArtifactsMove(dataDir, projectId);
            return {};
        },
    } satisfies Partial<ServiceImpl<typeof ProjectService>>;
}
