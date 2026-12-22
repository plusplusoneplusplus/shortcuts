import {
    type ProcessStore,
} from '@plusplusoneplusplus/forge';
import { resolveCanonicalOriginId } from '@plusplusoneplusplus/coc-native';
import {
    resolveWorkspaceRemoteUrl,
} from './origin-scope';

export interface PullRequestStorageScope {
    /** Directory key under <dataDir>/repos/ used for persistent PR state. */
    storageOriginId: string;
}

export type PullRequestStorageScopeInput = PullRequestStorageScope | string | undefined;

type PullRequestScopeProcessStore = Pick<ProcessStore, 'getWorkspaces' | 'updateWorkspace'>;

export interface ResolvePullRequestStorageScopeOptions {
    workspaceId: string;
    repoId: string;
    remoteUrl?: string | null;
    rootPath?: string | null;
    processStore?: PullRequestScopeProcessStore;
}

function trimNonEmpty(value: string | null | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed || undefined;
}

export function resolvePullRequestStorageId(
    workspaceId: string,
    scope?: PullRequestStorageScopeInput,
): string {
    if (typeof scope === 'string') return scope.trim() || workspaceId;
    return scope?.storageOriginId?.trim() || workspaceId;
}

export function isPullRequestOriginScoped(
    workspaceId: string,
    scope?: PullRequestStorageScopeInput,
): boolean {
    if (!scope) return false;
    if (typeof scope === 'string') return true;
    return Boolean(scope.storageOriginId?.trim());
}

export async function resolvePullRequestStorageScope(
    options: ResolvePullRequestStorageScopeOptions,
): Promise<PullRequestStorageScope> {
    const workspaceId = trimNonEmpty(options.workspaceId);
    const repoId = trimNonEmpty(options.repoId);
    if (!workspaceId || !repoId) {
        throw new Error('workspaceId and repoId are required to resolve pull-request storage scope');
    }

    const remoteUrl = await resolveWorkspaceRemoteUrl(
        { id: workspaceId, remoteUrl: options.remoteUrl, rootPath: options.rootPath },
        options.processStore,
    );
    return { storageOriginId: resolveCanonicalOriginId({ remoteUrl, workspaceId }) };
}
