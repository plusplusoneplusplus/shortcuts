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
 * folder ({@link saveSandboxProjectExtensions}), which a purge deletes.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { MCPServerConfig } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { SandboxProjectExtensions } from '@plusplusoneplusplus/coc-shared/coc';
import { DEFAULT_SKILLS_SETTINGS } from '@plusplusoneplusplus/forge';
import { resolvePathForHostFilesystem } from '@plusplusoneplusplus/coc-core/platform';
import { isRepoGroupWorkspaceId, readRepoGroup } from './repo-group-workspace';
import { resolveWorkspaceMcp } from './workspace-mcp-resolver';
import { isSandboxWorkspaceId, readSandboxRecordByWorkspace } from '../sandboxes/sandbox-service';

export interface ProjectExtensions {
    /** The project's own MCP server definitions (its root's `.vscode/mcp.json`). */
    mcpServers: Record<string, MCPServerConfig>;
    /** MCP server names the project turned off. */
    mcpOff: string[];
    /** Skill names the project turned off. */
    skillsOff: string[];
    /** The folder holding the project's own skills, when it exists. */
    skillsDir?: string;
}

/** The folder a workspace's own skills live in (`<root>/.github/skills`). */
export function projectSkillsDir(rootPath: string): string {
    return resolvePathForHostFilesystem(rootPath, DEFAULT_SKILLS_SETTINGS.installPath);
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

const SAVED_DIR = 'project-extensions';
const SAVED_FILE = 'extensions.json';
/** Largest skill file sent to another server, and the most all skills may send. */
export const PROJECT_SKILL_FILE_MAX_BYTES = 1024 * 1024;
export const PROJECT_SKILLS_MAX_BYTES = 4 * 1024 * 1024;

const savedRoot = (dataDir: string, workspaceId: string) => path.join(dataDir, 'repos', workspaceId, SAVED_DIR);
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
/** A skill or file path that stays inside its folder: no absolute paths, no `..`, no empty segments. */
const safeRelative = (p: string) => p.length > 0 && !p.includes('\\') && !path.posix.isAbsolute(p)
    && p.split('/').every(seg => seg.length > 0 && seg !== '.' && seg !== '..');

/** What a remote sandbox of a project gets: the project's own servers and skills, and its off lists. */
export async function projectExtensionsForSandbox(store: ProcessStore, dataDir: string, projectId: string): Promise<SandboxProjectExtensions | undefined> {
    const project = await readProjectExtensions(store, dataDir, projectId);
    if (!project) {return undefined;}
    const skills: NonNullable<SandboxProjectExtensions['skills']> = [];
    let total = 0;
    for (const entry of project.skillsDir ? await fs.promises.readdir(project.skillsDir, { withFileTypes: true }).catch(() => []) : []) {
        if (!entry.isDirectory()) {continue;}
        const root = path.join(project.skillsDir!, entry.name);
        const files: Array<{ path: string; content: string }> = [];
        const walk = async (dir: string, rel: string): Promise<void> => {
            for (const child of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
                const childRel = rel ? `${rel}/${child.name}` : child.name;
                if (child.isDirectory()) {await walk(path.join(dir, child.name), childRel); continue;}
                if (!child.isFile()) {continue;}
                const stat = await fs.promises.stat(path.join(dir, child.name)).catch(() => undefined);
                if (!stat || stat.size > PROJECT_SKILL_FILE_MAX_BYTES || total + stat.size > PROJECT_SKILLS_MAX_BYTES) {continue;}
                total += stat.size;
                files.push({ path: childRel, content: (await fs.promises.readFile(path.join(dir, child.name))).toString('base64') });
            }
        };
        await walk(root, '');
        if (files.some(f => f.path === 'SKILL.md')) {skills.push({ name: entry.name, files });}
    }
    const hasServers = Object.keys(project.mcpServers).length > 0;
    if (!hasServers && !project.mcpOff.length && !project.skillsOff.length && !skills.length) {return undefined;}
    return {
        ...(hasServers ? { mcpServers: project.mcpServers as Record<string, unknown> } : {}),
        ...(project.mcpOff.length ? { mcpOff: project.mcpOff } : {}),
        ...(project.skillsOff.length ? { skillsOff: project.skillsOff } : {}),
        ...(skills.length ? { skills } : {}),
    };
}

/**
 * Keep what another server sent for a sandbox it made: off lists and servers
 * in one file, skills as folders. Replaces an earlier copy; unsafe names and
 * paths are skipped.
 */
export async function saveSandboxProjectExtensions(dataDir: string, workspaceId: string, extensions: SandboxProjectExtensions): Promise<void> {
    const root = savedRoot(dataDir, workspaceId);
    await fs.promises.rm(root, { recursive: true, force: true });
    await fs.promises.mkdir(root, { recursive: true });
    const servers = extensions.mcpServers && typeof extensions.mcpServers === 'object' && !Array.isArray(extensions.mcpServers) ? extensions.mcpServers : {};
    await fs.promises.writeFile(path.join(root, SAVED_FILE), JSON.stringify({
        mcpServers: servers, mcpOff: strings(extensions.mcpOff), skillsOff: strings(extensions.skillsOff),
    }), { mode: 0o600 });
    let total = 0;
    for (const skill of Array.isArray(extensions.skills) ? extensions.skills : []) {
        if (typeof skill?.name !== 'string' || !safeRelative(skill.name) || skill.name.includes('/')) {continue;}
        for (const file of Array.isArray(skill.files) ? skill.files : []) {
            if (typeof file?.path !== 'string' || !safeRelative(file.path) || typeof file.content !== 'string') {continue;}
            const content = Buffer.from(file.content, 'base64');
            if (content.length > PROJECT_SKILL_FILE_MAX_BYTES || total + content.length > PROJECT_SKILLS_MAX_BYTES) {continue;}
            total += content.length;
            const target = path.join(root, 'skills', skill.name, ...file.path.split('/'));
            await fs.promises.mkdir(path.dirname(target), { recursive: true });
            await fs.promises.writeFile(target, content);
        }
    }
}

/** What {@link saveSandboxProjectExtensions} kept for a sandbox, if anything. */
function readSavedProjectExtensions(dataDir: string, workspaceId: string): ProjectExtensions | undefined {
    const root = savedRoot(dataDir, workspaceId);
    let saved: { mcpServers?: unknown; mcpOff?: unknown; skillsOff?: unknown };
    try {
        saved = JSON.parse(fs.readFileSync(path.join(root, SAVED_FILE), 'utf-8')) as typeof saved;
    } catch {
        return undefined;
    }
    const servers = saved.mcpServers && typeof saved.mcpServers === 'object' && !Array.isArray(saved.mcpServers)
        ? saved.mcpServers as Record<string, MCPServerConfig> : {};
    const skillsDir = path.join(root, 'skills');
    return {
        mcpServers: servers, mcpOff: strings(saved.mcpOff), skillsOff: strings(saved.skillsOff),
        ...(fs.existsSync(skillsDir) ? { skillsDir } : {}),
    };
}

/**
 * Add the project's own servers to a sandbox chat's MCP map (the project's
 * definition wins a name clash, as in the project itself) and drop the ones
 * the project turned off. `undefined` stays undefined when the project adds
 * nothing, so the caller keeps its default load.
 */
export function withProjectMcpServers(
    servers: Record<string, MCPServerConfig> | undefined,
    project: ProjectExtensions,
): Record<string, MCPServerConfig> | undefined {
    const own = Object.entries(project.mcpServers);
    if (!servers && own.length === 0) {return undefined;}
    const off = new Set(project.mcpOff);
    const result: Record<string, MCPServerConfig> = {};
    for (const [name, config] of Object.entries(servers ?? {})) {
        if (!off.has(name)) {result[name] = config;}
    }
    for (const [name, config] of own) {
        // The project's definition wins a name clash, also when it is switched off.
        delete result[name];
        if (!off.has(name) && config.enabled !== false) {result[name] = { ...config, tools: config.tools ?? ['*'] };}
    }
    return result;
}
