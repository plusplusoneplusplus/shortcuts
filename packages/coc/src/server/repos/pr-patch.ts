import { loadNativeGit, prPatchSource, type NativeGitPatchStore } from '@plusplusoneplusplus/coc-native';
import { loadSuppliedPatch, openRemotePatchStore } from '@plusplusoneplusplus/coc-native';
import { resolveWorkspaceExecutionContext } from '@plusplusoneplusplus/coc-native';
import type { ProvidersFileConfig } from '../providers/providers-config';
import type { RepoInfo } from './types';

/** Request-owned scopes need no registry, retained transport or patch-result cache. */
export async function loadPullRequestPatch(
    repo: RepoInfo,
    workspaceId: string,
    prId: number | string,
    config: ProvidersFileConfig,
    fetchDiff: () => Promise<string>,
    signal?: AbortSignal,
) {
    signal?.throwIfAborted();
    loadNativeGit();
    let store: NativeGitPatchStore | undefined;
    // A remote-only selection still supports hunks without inventing a checkout root.
    if (repo.localPath) {
        const source = prPatchSource(repo.remoteUrl ?? '', prId, config.providers.ado?.orgUrl);
        const execution = resolveWorkspaceExecutionContext(repo.localPath);
        store = openRemotePatchStore(workspaceId, execution, source);
    }
    try {
        return await loadSuppliedPatch(fetchDiff, store, signal);
    } finally {
        store?.dispose();
    }
}
