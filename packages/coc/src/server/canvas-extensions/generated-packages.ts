import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { type ProcessStore } from '@plusplusoneplusplus/forge';
import { isWithinDirectory, listGeneratedPackages, type DiscoveredCanvasExtension, type SessionOwner } from '@plusplusoneplusplus/coc-native';
import { resolveRepoGroupReadRoots, TRUSTED_READ_ONLY_DIRS } from '../tasks/tasks-handler-utils';
import { discoverCanvasExtensions } from './discovery';
import type { CLIConfig } from '@plusplusoneplusplus/coc-shared/coc';

// Package storage, staging and the managed-path guard moved to Rust
// (`@plusplusoneplusplus/coc-native`, `canvas-extensions`). This path keeps
// re-exporting the two the LLM tools import.
export { listGeneratedPackages, readSource } from '@plusplusoneplusplus/coc-native';

export const GENERATED_STARTUP_MS = 60_000;

/** Installed catalog remains workspace-wide; generated resolution always requires an exact owner. */
export async function resolveOwnerCanvasExtensions(options: {
    dataDir: string; workspaceId: string; processId: string; store: ProcessStore;
    config: Pick<CLIConfig, 'canvasExtensions'>;
}): Promise<DiscoveredCanvasExtension[]> {
    if (!options.config.canvasExtensions?.enabled) {return []; }
    const owner = await options.store.getProcess(options.processId, options.workspaceId);
    if (!owner || owner.archived || owner.metadata?.workspaceId !== options.workspaceId) { throw new Error('Canvas owner unavailable'); }
    return [...await discoverCanvasExtensions(options), ...listGeneratedPackages(options.dataDir, options).filter(item => item.status !== 'deleting').map(item => item.extension)];
}

/** Source access follows workspace/member and trusted staging roots, with realpath containment. */
export async function generatedSourceContext(dataDir: string, owner: SessionOwner, store: ProcessStore) {
    const process = await store.getProcess(owner.processId, owner.workspaceId);
    if (!process || process.archived || process.metadata?.workspaceId !== owner.workspaceId) { throw new Error('Canvas owner unavailable'); }
    if (!['autopilot', 'ralph'].includes(String(process.metadata?.mode))) { throw new Error('Generated publication requires a write-capable turn'); }
    if (process.type !== 'chat') { throw new Error('Generated source requires a conversation owner'); }
    const members = await resolveRepoGroupReadRoots(dataDir, store, owner.workspaceId);
    const workspace = (await store.getWorkspaces()).find(item => item.id === owner.workspaceId);
    if (!workspace) throw new Error('Canvas workspace owner is unavailable');
    const roots = members.length ? members.map(item => item.rootPath) : workspace ? [workspace.rootPath] : [];
    const realRoots = roots.map(root => fs.realpathSync(root));
    const cwd = process.workingDirectory ? fs.realpathSync(process.workingDirectory) : undefined;
    if (!cwd || !realRoots.some(root => isWithinDirectory(cwd, root))) { throw new Error('Conversation working directory is unavailable'); }
    return { cwd, roots: [...roots.map(root => path.resolve(root)), ...TRUSTED_READ_ONLY_DIRS.filter(root => fs.existsSync(root))] };
}

/** Node's check mode parses ESM without importing or executing it. */
export function checkGeneratedSyntax(sourcePath: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--check', sourcePath], {
            stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, signal, timeout: GENERATED_STARTUP_MS,
        });
        child.once('error', reject);
        child.once('exit', (code, killed) => code === 0 ? resolve() : reject(new Error(`Invalid extension syntax (${code ?? killed})`)));
    });
}
