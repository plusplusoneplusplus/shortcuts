import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { FileSchema, type ListFilesResponseSchema } from '../gen/coc/v1/file_pb';

const HOME = '/home/mock';

/** Folders the mock's server root has, and which are git repos. */
const TREE: Record<string, { name: string; git: boolean }[]> = {
    [HOME]: [{ name: 'code', git: false }, { name: 'notes', git: false }],
    [`${HOME}/code`]: [{ name: 'api', git: true }, { name: 'web', git: true }],
    [`${HOME}/notes`]: [],
    [`${HOME}/code/api`]: [],
    [`${HOME}/code/web`]: [],
};

/**
 * ROOT_KIND_SERVER on the mock: a small fixed folder tree under /home/mock
 * for the folder picker. Trusted reads are refused (the mock has no data
 * folder on disk).
 */
export const mockServerFs = {
    list(rawPath: string, showHidden: boolean): MessageInitShape<typeof ListFilesResponseSchema> {
        const trimmed = rawPath.trim();
        const dir = !trimmed || trimmed === '~' ? HOME : trimmed.replace(/^~(?=\/)/, HOME).replace(/\/+$/, '') || '/';
        const entries = TREE[dir];
        if (!entries) {throw new ConnectError('Directory not found', Code.NotFound);}
        const files = entries.filter(e => showHidden || !e.name.startsWith('.'))
            .map(e => create(FileSchema, { path: `${dir}/${e.name}`, name: e.name, isDir: true, isGitRepo: e.git }));
        const parent = dir.slice(0, dir.lastIndexOf('/')) || '/';
        return { files, rootPath: dir, parent: dir === '/' ? '' : parent };
    },
    get(rawPath: string): never {
        if (!rawPath.trim()) {throw new ConnectError('path is required', Code.InvalidArgument);}
        throw new ConnectError('Path is outside trusted directories', Code.PermissionDenied);
    },
};

