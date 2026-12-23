/**
 * A sandbox thread made for a local project gets the project's own MCP
 * servers and skills and its off lists; other sandboxes and workspaces don't.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { setHomeDirectoryOverride, clearMcpConfigCache } from '../../../src/agents';
import { createRepoGroup } from '../../../src/server/workspaces/repo-group-workspace';
import { saveSandboxProjectExtensions, withProjectMcpServers } from '@plusplusoneplusplus/coc-native';
import { projectExtensionsForSandbox, readProjectExtensions, sandboxProjectExtensions } from '../../../src/server/workspaces/project-extensions';
import { resolveChatMcpServersForWorkspace } from '../../../src/server/executors/mcp-tool-enforcement';
import { resolveSkillConfig } from '../../../src/server/executors/skill-config-resolver';
import { DocumentCollection } from '../../../src/server/storage/document-collection';
import { createSandboxRequestJson, createSandboxRequestMessage } from '../../../src/server/sandboxes/sandbox-messages';
import { create } from '@bufbuild/protobuf';
import { CreateSandboxRequestSchema } from '@plusplusoneplusplus/coc-api';

function writeJson(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
}

function writeSkill(root: string, name: string): void {
    const dir = path.join(root, '.github', 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test\n---\nbody\n`);
}

describe('project extensions for sandbox threads', () => {
    let tmp: string;
    let store: SqliteProcessStore;
    let repo: string;
    let sandboxRoot: string;
    let projectId: string;
    let projectRoot: string;

    beforeEach(async () => {
        tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-project-ext-')));
        setHomeDirectoryOverride(path.join(tmp, 'home'));
        clearMcpConfigCache();
        store = new SqliteProcessStore({ dbPath: ':memory:' });
        repo = path.join(tmp, 'repo');
        sandboxRoot = path.join(tmp, 'sandbox');
        fs.mkdirSync(repo, { recursive: true });
        fs.mkdirSync(sandboxRoot, { recursive: true });
        writeJson(path.join(repo, '.vscode', 'mcp.json'), { servers: { repoServer: { type: 'stdio', command: 'repo-cmd' } } });
        await store.registerWorkspace({ id: 'ws-repo', name: 'Repo', rootPath: repo });
        const group = await createRepoGroup(tmp, store, { name: 'P', members: ['ws-repo'] });
        projectId = group.id;
        projectRoot = group.rootPath;
        writeJson(path.join(projectRoot, '.vscode', 'mcp.json'), { servers: { projectServer: { type: 'http', url: 'https://mcp.example.test' } } });
        writeSkill(projectRoot, 'project-skill');

        // The sandbox's clone has the repo's own config, as a checkout would.
        writeJson(path.join(sandboxRoot, '.vscode', 'mcp.json'), { servers: { repoServer: { type: 'stdio', command: 'repo-cmd' } } });
        await store.registerWorkspace({ id: 'sandbox-sbloc', name: 'sb', rootPath: sandboxRoot, virtual: true });
        await store.registerWorkspace({ id: 'sandbox-sbrem', name: 'sb2', rootPath: sandboxRoot, virtual: true });
        const records = new DocumentCollection<Record<string, unknown>>(store.getDatabase(), 'sandboxes');
        records.put('_server', 'sbloc', { id: 'sbloc', local: true, origin: { server: 'me', project: projectId } });
        records.put('_server', 'sbrem', { id: 'sbrem', origin: { server: 'other', project: 'group-x' } });
    });

    afterEach(() => {
        setHomeDirectoryOverride(null);
        clearMcpConfigCache();
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('reads the project\'s own servers and skills, with nothing off by default', async () => {
        const ext = await readProjectExtensions(store, tmp, projectId);
        expect(Object.keys(ext!.mcpServers)).toEqual(['projectServer']);
        expect(ext!.mcpOff).toEqual([]);
        expect(ext!.skillsOff).toEqual([]);
        expect(ext!.skillsDir).toBe(path.join(projectRoot, '.github', 'skills'));
        expect(await readProjectExtensions(store, tmp, 'ws-repo')).toBeUndefined();
    });

    it('lists as off every server the project sees but does not enable', async () => {
        await store.updateWorkspace(projectId, { enabledMcpServers: ['projectServer'], disabledSkills: ['some-skill'] });
        const ext = await readProjectExtensions(store, tmp, projectId);
        expect(ext!.mcpOff).toEqual(['repoServer']);
        expect(ext!.skillsOff).toEqual(['some-skill']);
    });

    it('gives a local sandbox thread the project\'s servers and drops the ones it turned off', async () => {
        const before = await resolveChatMcpServersForWorkspace({ store, dataDir: tmp, workspaceId: 'sandbox-sbloc', workingDirectory: sandboxRoot });
        expect(Object.keys(before!).sort()).toEqual(['projectServer', 'repoServer']);
        expect(before!.projectServer.tools).toEqual(['*']);

        await store.updateWorkspace(projectId, { enabledMcpServers: ['projectServer'] });
        const after = await resolveChatMcpServersForWorkspace({ store, dataDir: tmp, workspaceId: 'sandbox-sbloc', workingDirectory: sandboxRoot });
        expect(Object.keys(after!)).toEqual(['projectServer']);

        // A sandbox another server made, and a plain repo, are unchanged.
        const remote = await resolveChatMcpServersForWorkspace({ store, dataDir: tmp, workspaceId: 'sandbox-sbrem', workingDirectory: sandboxRoot });
        expect(Object.keys(remote!)).toEqual(['repoServer']);
        expect(await sandboxProjectExtensions(store, tmp, 'ws-repo')).toBeUndefined();
    });

    it('gives a local sandbox thread the project\'s skills folder and off list', async () => {
        await store.updateWorkspace(projectId, { disabledSkills: ['noisy'] });
        const local = await resolveSkillConfig(store, tmp, 'sandbox-sbloc', sandboxRoot);
        expect(local.skillDirectories).toContain(path.join(projectRoot, '.github', 'skills'));
        expect(local.disabledSkills).toEqual(['noisy']);
        const remote = await resolveSkillConfig(store, tmp, 'sandbox-sbrem', sandboxRoot);
        expect(remote.skillDirectories ?? []).not.toContain(path.join(projectRoot, '.github', 'skills'));
        expect(remote.disabledSkills).toBeUndefined();
    });

    it('gives a project chat running in a member folder the project\'s own skills', async () => {
        const config = await resolveSkillConfig(store, tmp, projectId, repo);
        expect(config.skillDirectories).toContain(path.join(projectRoot, '.github', 'skills'));
    });

    it('sends a remote sandbox a copy of the project\'s servers, skills and off lists, and the host uses it', async () => {
        await store.updateWorkspace(projectId, { enabledMcpServers: ['projectServer'], disabledSkills: ['noisy'] });
        const sent = await projectExtensionsForSandbox(store, tmp, projectId);
        expect(Object.keys(sent!.mcpServers!)).toEqual(['projectServer']);
        expect(sent!.mcpOff).toEqual(['repoServer']);
        expect(sent!.skillsOff).toEqual(['noisy']);
        expect(sent!.skills!.map(s => s.name)).toEqual(['project-skill']);

        // Over the wire and back.
        const wire = create(CreateSandboxRequestSchema, createSandboxRequestMessage({ repos: [], projectExtensions: sent! }));
        const received = createSandboxRequestJson(wire).projectExtensions!;
        expect(received).toEqual(sent);

        await saveSandboxProjectExtensions(tmp, 'sandbox-sbrem', {
            ...received,
            skills: [...received.skills!, { name: '..', files: [{ path: 'SKILL.md', content: '' }] },
                { name: 'evil', files: [{ path: '../../escape.md', content: Buffer.from('x').toString('base64') }] }],
        });
        expect(fs.existsSync(path.join(tmp, 'repos', 'escape.md'))).toBe(false);
        const remote = await resolveChatMcpServersForWorkspace({ store, dataDir: tmp, workspaceId: 'sandbox-sbrem', workingDirectory: sandboxRoot });
        expect(Object.keys(remote!)).toEqual(['projectServer']);
        const skills = await resolveSkillConfig(store, tmp, 'sandbox-sbrem', sandboxRoot);
        const savedSkills = path.join(tmp, 'repos', 'sandbox-sbrem', 'project-extensions', 'skills');
        expect(skills.skillDirectories).toContain(savedSkills);
        expect(fs.existsSync(path.join(savedSkills, 'project-skill', 'SKILL.md'))).toBe(true);
        expect(skills.disabledSkills).toEqual(['noisy']);
    });

    it('sends nothing for a project with nothing of its own', async () => {
        fs.rmSync(path.join(projectRoot, '.vscode'), { recursive: true });
        fs.rmSync(path.join(projectRoot, '.github'), { recursive: true });
        clearMcpConfigCache();
        expect(await projectExtensionsForSandbox(store, tmp, projectId)).toBeUndefined();
    });

    it('keeps an undefined map when the project adds nothing', () => {
        expect(withProjectMcpServers(undefined, { mcpServers: {}, mcpOff: [], skillsOff: [] })).toBeUndefined();
        expect(withProjectMcpServers({ a: { type: 'stdio', command: 'x', tools: ['*'] } }, { mcpServers: {}, mcpOff: ['a'], skillsOff: [] })).toEqual({});
    });
});
