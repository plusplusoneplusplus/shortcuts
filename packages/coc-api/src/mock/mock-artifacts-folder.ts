/** The mock server's artifacts folders: a move is done at once, and a path in `/missing` can't be found later. */
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError, type ServiceImpl } from '@connectrpc/connect';
import { ArtifactsFolderSchema, type ProjectService } from '../gen/coc/v1/project_pb';

export function createMockArtifactsFolder(checkProject: (id: string) => unknown) {
    const paths = new Map<string, string>();
    const folder = (projectId: string) => {
        const path = paths.get(projectId) ?? '';
        return create(ArtifactsFolderSchema, {
            path, defaultPath: '/home/mock/.coc/repos', artifactCount: 3, sizeBytes: 2_400_000n,
            missingReason: path.startsWith('/missing') ? `Can't find the artifacts folder ${path}. Reconnect the drive, or put the folder back.` : '',
        });
    };
    return {
        getArtifactsFolder: ({ projectId }) => { checkProject(projectId); return { folder: folder(projectId) }; },
        moveArtifactsFolder: ({ projectId, path, leaveMissing }) => {
            checkProject(projectId);
            if (path && !path.startsWith('/')) {throw new ConnectError("Enter the folder's full path", Code.InvalidArgument);}
            const now = folder(projectId);
            if (now.missingReason && !leaveMissing) {throw new ConnectError(now.missingReason, Code.FailedPrecondition);}
            paths.set(projectId, path);
            return { folder: folder(projectId) };
        },
        cancelArtifactsMove: ({ projectId }) => { checkProject(projectId); return {}; },
    } satisfies Partial<ServiceImpl<typeof ProjectService>>;
}
