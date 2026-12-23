import type { CocRequestOptions } from '../../../api/coc-client';
import type { ExplorerBlobResponse, ExplorerContentReplaceFile, ExplorerContentReplaceOptions, ExplorerContentReplaceResponse, ExplorerContentSearchOptions, ExplorerContentSearchResponse, ExplorerFilesOptions, ExplorerFilesResponse, ExplorerSearchOptions, ExplorerSearchResponse, ExplorerTreeEntry, ExplorerTreeOptions, ExplorerTreeResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClient } from '../../../api/cocClient';
import { repoFiles, serverFiles } from './repoFiles';
import { getCocClientForWorkspace, resolveCloneRoute } from '../../../repos/cloneRegistry';
import { tr } from '../../../../i18n';

/** Drops `.git` folders at any depth of a tree listing. */
export function withoutGitFolders(entries: ExplorerTreeEntry[]): ExplorerTreeEntry[] {
    return entries
        .filter(entry => !(entry.type === 'dir' && entry.name.toLowerCase() === '.git'))
        .map(entry => (entry.children ? { ...entry, children: withoutGitFolders(entry.children) } : entry));
}

export const explorerApi = {
    deleteEntry(workspaceId: string, path: string, routingRef?: string | null): Promise<{ success: true }> {
        const ref = routingRef === undefined ? workspaceId : routingRef;
        if (resolveCloneRoute(ref).kind === 'unresolved-remote') {
            return Promise.reject(new Error(tr('repoDetail.theOwningServerIsUnavailableDeletion')));
        }
        return repoFiles(getCocClientForWorkspace(ref)).deleteEntry(workspaceId, path);
    },
    /** A folder listing, without Git metadata folders (as VS Code hides `.git`). */
    tree(workspaceId: string, options?: ExplorerTreeOptions, routingRef?: string | null): Promise<ExplorerTreeResponse> {
        return repoFiles(getCocClientForWorkspace(routingRef === undefined ? workspaceId : routingRef))
            .tree(workspaceId, options)
            .then(response => ({ ...response, entries: withoutGitFolders(response.entries) }));
    },

    listFiles(
        workspaceId: string,
        options?: ExplorerFilesOptions & Pick<CocRequestOptions, 'signal'>,
        routingRef?: string | null,
    ): Promise<ExplorerFilesResponse> {
        return repoFiles(getCocClientForWorkspace(routingRef === undefined ? workspaceId : routingRef))
            .listFiles(workspaceId, options);
    },

    searchFiles(
        workspaceId: string,
        query: string,
        options?: ExplorerSearchOptions & Pick<CocRequestOptions, 'signal'>,
        routingRef?: string | null,
    ): Promise<ExplorerSearchResponse> {
        return repoFiles(getCocClientForWorkspace(routingRef === undefined ? workspaceId : routingRef))
            .searchFiles(workspaceId, query, options);
    },

    searchContent(
        workspaceId: string,
        query: string,
        options?: ExplorerContentSearchOptions & Pick<CocRequestOptions, 'signal'>,
        routingRef?: string | null,
    ): Promise<ExplorerContentSearchResponse> {
        return repoFiles(getCocClientForWorkspace(routingRef === undefined ? workspaceId : routingRef))
            .searchContent(workspaceId, query, options);
    },

    replaceContent(
        workspaceId: string,
        query: string,
        replacement: string,
        files: ExplorerContentReplaceFile[],
        options?: ExplorerContentReplaceOptions,
        routingRef?: string | null,
    ): Promise<ExplorerContentReplaceResponse> {
        return repoFiles(getCocClientForWorkspace(routingRef === undefined ? workspaceId : routingRef))
            .replaceContent(workspaceId, query, replacement, files, options);
    },

    readBlob(
        workspaceId: string,
        path: string,
        options?: Pick<CocRequestOptions, 'signal'>,
        routingRef?: string | null,
    ): Promise<ExplorerBlobResponse> {
        return repoFiles(getCocClientForWorkspace(routingRef === undefined ? workspaceId : routingRef))
            .readBlob(workspaceId, path, options);
    },

    writeBlob(
        workspaceId: string,
        path: string,
        content: string,
        routingRef?: string | null,
        baseRevision?: string,
    ): Promise<{ success: boolean; revision?: string }> {
        if (baseRevision === undefined) {
            return Promise.reject(new Error(tr('shared.fileRevisionUnavailable')));
        }
        return repoFiles(getCocClientForWorkspace(routingRef === undefined ? workspaceId : routingRef))
            .writeBlob(workspaceId, path, content, baseRevision);
    },

    reveal(workspaceId: string, path: string, routingRef?: string | null): Promise<void> {
        const ref = routingRef === undefined ? workspaceId : routingRef;
        // Never let a remote clone's path fall through to the local server.
        if (resolveCloneRoute(ref).kind === 'unresolved-remote') {
            return Promise.reject(new Error(tr('repoDetail.theOwningServerIsUnavailableThe')));
        }
        return repoFiles(getCocClientForWorkspace(ref)).reveal(workspaceId, path);
    },

    async readTrustedBlob(path: string, options?: Pick<CocRequestOptions, 'signal'>): Promise<ExplorerBlobResponse> {
        // Trusted-blob reads are not workspace-scoped; keep them on the local client.
        const res = await serverFiles(getSpaCocClient()).readFile(path, options);
        return { content: res.content, encoding: res.binary ? 'base64' : 'utf-8', mimeType: res.mimeType };
    },
};
