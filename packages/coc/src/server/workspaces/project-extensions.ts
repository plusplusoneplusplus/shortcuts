/**
 * A project's own MCP servers and skills, and the ones it turned off, as its
 * sandbox threads see them.
 *
 * A project (group workspace) keeps its own servers in its root's
 * `.vscode/mcp.json`, its own skills in its root's `.github/skills`, and its
 * on/off choices on its workspace record (`enabledMcpServers`,
 * `disabledSkills`). Chats in the project workspace read those directly. A
 * sandbox thread runs in its own workspace (the cloned repos), so without this
 * it would see none of them: a sandbox this server made for one of its own
 * projects reads the project live, through {@link sandboxProjectExtensions};
 * a sandbox another server made gets a copy with its start request
 * ({@link projectExtensionsForSandbox}), kept in the sandbox workspace's data
 * folder (coc-native `saveSandboxProjectExtensions`), which a purge deletes.
 */

import * as fs from 'fs';
import type { MCPServerConfig } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { SandboxProjectExtensions } from '@plusplusoneplusplus/coc-shared/coc';
import {
    DEFAULT_SKILLS_SETTINGS, packProjectExtensions, readSavedProjectExtensions, resolvePathForHostFilesystem, type ProjectExtensionSet,
} from '@plusplusoneplusplus/coc-native';
import { isRepoGroupWorkspaceId, readRepoGroup } from './repo-group-workspace';
import { resolveWorkspaceMcp } from './workspace-mcp-resolver';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';

/** A project's own MCP servers, off lists and skills folder. */
export type ProjectExtensions = ProjectExtensionSet<MCPServerConfig>;

/** The folder a workspace's own skills live in (`<root>/.github/skills`). */
export function projectSkillsDir(rootPath: string): string {
    return resolvePathForHostFilesystem(rootPath, [DEFAULT_SKILLS_SETTINGS.installPath]);
}

/** A local project's own servers, skills and off lists, read live. */
export async function readProjectExtensions(store: ProcessStore, dataDir: string, projectId: string): Promise<ProjectExtensions | undefined> {
    if (!isRepoGroupWorkspaceId(projectId) || !readRepoGroup(dataDir, projectId)) {return undefined;}
    const ws = (await store.getWorkspaces()).find(w => w.id === projectId);
    if (!ws) {return undefined;}
    const resolution = await resolveWorkspaceMcp({ store, dataDir, workspace: ws });
    const enabled = ws.enabledMcpServers;
    const mcpOff = enabled === null || enabled === undefined ? [] : Object.keys(resolution.servers).filter(name => !enabled.includes(name));
    const skillsDir = ws.rootPath ? projectSkillsDir(ws.rootPath) : undefined;
    return {
        mcpServers: resolution.workspace.mcpServers,
        mcpOff,
        skillsOff: [...(ws.disabledSkills ?? [])],
        ...(skillsDir && fs.existsSync(skillsDir) ? { skillsDir } : {}),
    };
}

/**
 * The project extensions a sandbox thread's workspace gets: undefined for any
 * workspace that is not a sandbox made for a project of this server.
 */
export async function sandboxProjectExtensions(store: ProcessStore, dataDir: string | undefined, workspaceId: string | undefined): Promise<ProjectExtensions | undefined> {
    if (!dataDir || !workspaceId || !isSandboxWorkspaceId(workspaceId)) {return undefined;}
    const record = readSandboxRecordByWorkspace(store, workspaceId);
    if (!record) {return undefined;}
    const projectId = record.local ? record.origin?.project : undefined;
    return projectId ? readProjectExtensions(store, dataDir, projectId) : readSavedProjectExtensions(dataDir, workspaceId);
}

/** What a remote sandbox of a project gets: the project's own servers and skills, and its off lists. */
export async function projectExtensionsForSandbox(store: ProcessStore, dataDir: string, projectId: string): Promise<SandboxProjectExtensions | undefined> {
    const project = await readProjectExtensions(store, dataDir, projectId);
    return project && packProjectExtensions(project);
}
