import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProcessStore } from '@plusplusoneplusplus/forge';
import { isWithinDirectory, type SessionOwner } from '@plusplusoneplusplus/coc-native';
import { resolveRepoGroupReadRoots, TRUSTED_READ_ONLY_DIRS } from '../tasks/tasks-handler-utils';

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
