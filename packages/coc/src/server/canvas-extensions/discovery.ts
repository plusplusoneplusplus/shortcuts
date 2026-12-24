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

/** A folder whose child folders are extensions. */
export interface CanvasExtensionFolder {
    directory: string;
    ownerWorkspaceId: string;
    /** The repo it is in; none for the user's own. */
    repoRoot?: string;
}

/**
 * Where a workspace's extensions are: its own folder, or that of each live
 * member of a repo group, then the user's. None while extensions are off.
 */
export async function canvasExtensionFolders(options: CanvasExtensionDiscoveryOptions): Promise<CanvasExtensionFolder[]> {
    if (!options.config.canvasExtensions?.enabled) return [];

    const { store, dataDir, workspaceId } = options;
    const folders: CanvasExtensionFolder[] = [];
    const addRepo = (ownerWorkspaceId: string, repoRoot: string) =>
        folders.push({ directory: path.join(repoRoot, '.github', 'extensions'), ownerWorkspaceId, repoRoot });
    if (isRepoGroupWorkspaceId(workspaceId)) {
        for (const member of await resolveRepoGroupMembers(dataDir, store, workspaceId)) {
            if (!member.stale && member.rootPath) addRepo(member.workspaceId, member.rootPath);
        }
    } else {
        const workspace = (await store.getWorkspaces()).find(w => w.id === workspaceId);
        if (workspace && !workspace.virtual) addRepo(workspace.id, workspace.rootPath);
    }
    // COPILOT_HOME is runtime storage isolation, never the user discovery root.
    folders.push({ directory: path.join(os.homedir(), '.copilot', 'extensions'), ownerWorkspaceId: 'global' });
    return folders;
}

/**
 * The extensions in {@link canvasExtensionFolders}; the folder scan runs in
 * Rust. Reads discovery metadata only; importing an extension belongs to the
 * runtime host.
 */
export async function discoverCanvasExtensions(
    options: CanvasExtensionDiscoveryOptions,
): Promise<DiscoveredCanvasExtension[]> {
    const extensions: DiscoveredCanvasExtension[] = [];
    for (const { directory, ownerWorkspaceId, repoRoot } of await canvasExtensionFolders(options)) {
        extensions.push(...await discoverCanvasExtensionDirectory(directory, ownerWorkspaceId, repoRoot));
    }
    return extensions;
}
