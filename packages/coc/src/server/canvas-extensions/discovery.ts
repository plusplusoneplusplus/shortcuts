import * as os from 'os';
import * as path from 'path';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { discoverCanvasExtensionDirectory, type DiscoveredCanvasExtension } from '@plusplusoneplusplus/coc-native';
import { isRepoGroupWorkspaceId, resolveRepoGroupMembers } from '../workspaces/repo-group-workspace';

export interface CanvasExtensionDiscoveryOptions {
    config: Pick<CLIConfig, 'canvasExtensions'>;
    store: ProcessStore;
    dataDir: string;
    workspaceId: string;
}

/**
 * The extension roots of a workspace (its own, or each live member of a repo
 * group) and the user's; the folder scan runs in Rust. Reads discovery
 * metadata only; importing an extension belongs to the runtime host.
 */
export async function discoverCanvasExtensions(
    options: CanvasExtensionDiscoveryOptions,
): Promise<DiscoveredCanvasExtension[]> {
    if (!options.config.canvasExtensions?.enabled) return [];

    const { store, dataDir, workspaceId } = options;
    const roots: { ownerWorkspaceId: string; rootPath: string }[] = [];
    if (isRepoGroupWorkspaceId(workspaceId)) {
        for (const member of await resolveRepoGroupMembers(dataDir, store, workspaceId)) {
            if (!member.stale && member.rootPath) {
                roots.push({ ownerWorkspaceId: member.workspaceId, rootPath: member.rootPath });
            }
        }
    } else {
        const workspace = (await store.getWorkspaces()).find(w => w.id === workspaceId);
        if (workspace && !workspace.virtual) {
            roots.push({ ownerWorkspaceId: workspace.id, rootPath: workspace.rootPath });
        }
    }

    const extensions: DiscoveredCanvasExtension[] = [];
    for (const root of roots) {
        extensions.push(...await discoverCanvasExtensionDirectory(
            path.join(root.rootPath, '.github', 'extensions'), root.ownerWorkspaceId, root.rootPath,
        ));
    }
    // COPILOT_HOME is runtime storage isolation, never the user discovery root.
    extensions.push(...await discoverCanvasExtensionDirectory(path.join(os.homedir(), '.copilot', 'extensions'), 'global'));
    return extensions;
}
