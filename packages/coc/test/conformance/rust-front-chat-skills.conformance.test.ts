/**
 * A chat's agent must get the same skills whoever picks them: this process
 * (default), or coc-server with COC_STORE_OWNER_CHAT_SKILLS=server. Both pick
 * from the same folders and settings, for chats in a repo, a project, sandboxes
 * and no repo, and must name the same folders and names that are off, and put
 * the same folder of skills together. This test process stands in for the Node
 * server and answers coc-server's `skill-context` query with the real code.
 * Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DocumentCollection, configureInternalChannel, saveSandboxProjectExtensions } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { createChatSkills, type ChatSkills, type PickChatSkills } from '../../src/server/executors/chat-skills';
import { setFrontSecret } from '../../src/server/front';
import { createFrontEventHandler } from '../../src/server/front-events';
import { GLOBAL_SKILLS_PLUGIN_ID, getPluginService } from '../../src/server/plugins';
import { saveSandboxPluginSnapshot } from '../../src/server/sandboxes/sandbox-plugins';
import { readSkillFolderConfig } from '../../src/server/skills/skill-ops';
import { skillsFrontRegistration } from '../../src/server/skills/front-registration';
import { createRepoGroup } from '../../src/server/workspaces/repo-group-workspace';
import { builtCocServer, rustFrontUnavailable } from './targets';

const why = rustFrontUnavailable();
const CHILD = path.resolve(__dirname, '../fixtures/codex-remote/front-child.cjs');
const SKILLS = '.github/skills';

describe.skipIf(why !== undefined)(`Rust front chat skills${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let dataDir: string;
    let store: SqliteProcessStore;
    let server: http.Server;
    let front: ChildProcess | undefined;
    let node: PickChatSkills;
    let rust: PickChatSkills;
    let project: { id: string; rootPath: string };
    let plugin: string;
    let pluginsEnabled = true;
    const home = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

    const at = (...parts: string[]) => path.join(dir, ...parts);
    const write = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };
    const skill = (folder: string, ...names: string[]) => {
        for (const name of names) {write(path.join(folder, name, 'SKILL.md'), `---\nname: ${name}\n---\nFrom ${path.relative(dir, folder)}\n`);}
    };
    const config = (lines: string[]) => write(at('home', '.coc', 'config.yaml'), ['skills:', ...lines.map(line => `  ${line}`), ''].join('\n'));
    const preferences = (text: string) => write(path.join(dataDir, 'preferences.json'), text);

    /** The folders of skills put together for chats: links by their target, files by their text. */
    function putTogether(): Record<string, string> {
        const root = path.join(dataDir, 'skills-effective');
        const found: Record<string, string> = {};
        const walk = (folder: string) => {
            for (const entry of fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : []) {
                const full = path.join(folder, entry.name);
                if (entry.isDirectory()) {walk(full);} else {found[path.relative(root, full)] = entry.isSymbolicLink() ? fs.readlinkSync(full) : fs.readFileSync(full, 'utf8');}
            }
        };
        walk(root);
        fs.rmSync(root, { recursive: true, force: true });
        return found;
    }

    /** Has both pick, which must do the same; what they picked, or the error. */
    async function both(...place: Parameters<PickChatSkills>): Promise<ChatSkills & { names: string[]; error?: string }> {
        const ask = async (pick: PickChatSkills) => {
            // The channel puts coc-server's name before its errors.
            const picked = await pick(...place).catch((error: Error) => ({ error: error.message.replace(/^coc-server: /, '') }));
            // Node leaves out what is empty in several ways.
            return { picked: JSON.parse(JSON.stringify(picked)) as ChatSkills & { error?: string }, made: putTogether() };
        };
        const ours = await ask(node);
        const theirs = await ask(rust);
        expect(theirs, JSON.stringify(place)).toEqual(ours);
        const names = Object.keys(ours.made).map(file => file.split(path.sep)).filter(([folder]) => !folder.includes('-claude-plugin'));
        return { ...ours.picked, names: names.map(([, name]) => name).filter(name => !name.startsWith('.')) };
    }

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-skills-')));
        dataDir = at('data');
        process.env.HOME = process.env.USERPROFILE = at('home');
        expect(os.homedir()).toBe(at('home'));

        skill(at('repo', SKILLS), 'own', 'shared', 'off-here');
        skill(at('second', SKILLS), 'member', 'shared');
        skill(at('repo', 'tools', 'skills'), 'extra', 'shared');
        skill(at('far'), 'far');
        skill(at('single'), '.');
        skill(at('home', 'OneDrive', SKILLS), 'cloud', 'shared');
        skill(path.join(dataDir, 'skills'), 'mine', 'shared', 'off-everywhere', 'canvas');
        skill(at('box', SKILLS), 'in-box');
        skill(at('box', 'tools', 'skills'), 'box-extra');
        fs.mkdirSync(at('bare'));
        config([]);

        store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
        const extras = ['tools', at('far'), at('missing'), at('single')];
        await store.registerWorkspace({ id: 'repo', name: 'repo', rootPath: at('repo'), disabledSkills: ['off-here', 'gone'], extraSkillFolders: extras });
        for (const id of ['second', 'bare']) {await store.registerWorkspace({ id, name: id, rootPath: at(id) });}
        project = await createRepoGroup(dataDir, store, { name: 'P', members: ['repo', 'second'] });
        await store.updateWorkspace(project.id, { disabledSkills: ['member'] });
        skill(path.join(project.rootPath, SKILLS), 'of-project', 'shared');
        const records = new DocumentCollection<Record<string, unknown>>(store.getDatabase(), 'sandboxes');
        for (const [id, record] of Object.entries({
            here: { local: true, origin: { server: 'me', project: project.id } },
            sent: { origin: { server: 'other', project: 'group-x' } },
            broken: { origin: { server: 'other', project: 'group-x' } },
        })) {
            await store.registerWorkspace({ id: `sandbox-${id}`, name: id, rootPath: at('box'), virtual: true, extraSkillFolders: ['tools'] });
            records.put('_server', id, { id, ...record });
        }
        await saveSandboxProjectExtensions(dataDir, 'sandbox-sent', {
            mcpServers: {}, mcpOff: [], skillsOff: ['sent-off'], skills: [{ name: 'sent-skill', files: [{ path: 'SKILL.md', content: Buffer.from('x').toString('base64') }] }],
        });
        const file = (text: string) => [{ path: 'SKILL.md', content: Buffer.from(text).toString('base64') }];
        await saveSandboxPluginSnapshot(dataDir, 'sandbox-sent', {
            globalEnabled: true, globalDisabledSkills: ['box-off'], globalSkills: ['theirs', 'box-off', 'shared'].map(name => ({ name, files: file(name) })),
            plugins: [{ id: 'boxed@x', source: { kind: 'files', files: [{ path: 'skills/boxed/SKILL.md', content: Buffer.from('boxed').toString('base64') }] } }],
        });

        skill(at('plugin', 'skills'), 'plugged', 'shared', 'mine');
        write(at('plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'plug', version: '1.0.0' }));
        plugin = (await getPluginService(dataDir).install(at('plugin'))).id;

        const answer = createFrontEventHandler([skillsFrontRegistration({
            dataDir, store, config: () => ({ plugins: { enabled: pluginsEnabled } }) as unknown as ResolvedCLIConfig,
        })]);
        server = http.createServer((req, res) => {
            if (!answer(req, res)) {
                res.writeHead(req.url === '/api/health' ? 200 : 404, { 'content-type': 'application/json' });
                res.end('{}');
            }
        });
        await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });

        const info = at('front.json');
        front = spawn(builtCocServer(), ['--port', '0', '--node', process.execPath, '--entry', CHILD], {
            env: { ...process.env, COC_SERVER_WITHOUT_NODE: '0', COC_STORE_OWNER_CHAT_SKILLS: 'server', FRONT_INFO_FILE: info, FRONT_NODE_PORT: String((server.address() as AddressInfo).port) },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        front.stderr!.on('data', chunk => { stderr += String(chunk); });
        const deadline = Date.now() + 60_000;
        while (!stderr.includes('[coc-server] ready') || !fs.existsSync(info)) {
            if (Date.now() > deadline || front.exitCode !== null) {throw new Error(`coc-server did not start: ${stderr}`);}
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        const channel = JSON.parse(fs.readFileSync(info, 'utf8')) as { port: number; secret: string };
        configureInternalChannel(channel);
        setFrontSecret(channel.secret);
        const deps = { store, dataDir, folders: () => readSkillFolderConfig(), pluginsEnabled: () => pluginsEnabled };
        node = createChatSkills(deps, 'node');
        rust = createChatSkills(deps, 'server');
    }, 120_000);
    afterAll(async () => {
        configureInternalChannel(undefined);
        setFrontSecret(undefined);
        if (front && front.exitCode === null) {
            const exited = new Promise(resolve => front!.once('exit', resolve));
            front.kill('SIGTERM');
            await exited;
        }
        await new Promise(resolve => { server ? server.close(resolve) : resolve(undefined); });
        store?.close();
        for (const [name, value] of Object.entries(home)) {
            if (value === undefined) {delete process.env[name];} else {process.env[name] = value;}
        }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    /** Every kind of place a chat can be in. */
    async function everywhere() {
        for (const id of ['repo', 'second', 'bare', project.id, 'sandbox-here', 'sandbox-sent', 'unknown', undefined]) {
            for (const folder of [at('repo'), at('second'), at('bare'), at('box'), project.rootPath, at('missing'), undefined]) {await both(id, folder);}
        }
    }

    it('picks the same skills for a chat in every place', async () => {
        const repo = await both('repo', at('repo'));
        expect(repo.disabledSkills).toEqual(['off-here', 'gone']);
        expect(repo.skillDirectories).toHaveLength(1);
        expect(repo.names).toEqual(expect.arrayContaining(['own', 'shared', 'extra', 'far', 'plugged', 'mine', 'cloud']));
        expect(repo.names).not.toContain('off-here');
        expect((await both(project.id, at('second'))).names).toEqual(expect.arrayContaining(['own', 'of-project']));
        expect((await both('sandbox-here', at('box'))).names).toEqual(expect.arrayContaining(['in-box', 'box-extra', 'of-project']));
        const sent = await both('sandbox-sent', at('box'));
        expect(sent.names).toEqual(expect.arrayContaining(['in-box', 'theirs', 'boxed']));
        expect(sent.names).not.toContain('mine');
        expect(sent.disabledSkills).toContain('box-off');
        await everywhere();
    }, 120_000);

    it('picks the same skills with other settings', async () => {
        for (const text of ['{"globalDisabledSkills":["off-everywhere","shared","gone"]}', '{"globalDisabledSkills":[]}', '{"globalDisabledSkills":"mine"}', '[]', '{broken']) {
            preferences(text);
            for (const id of ['repo', 'bare', 'sandbox-sent', undefined]) {await both(id, at('repo'));}
        }
        preferences('{"globalDisabledSkills":["off-everywhere"]}');
        config(['autoDetectDefaultFolders: false', `globalExtraFolders: [${JSON.stringify(at('far'))}, "~/OneDrive", "relative", " ", ${JSON.stringify(at('missing'))}]`]);
        const picked = await both('bare', at('bare'));
        expect(picked.names).toEqual(expect.arrayContaining(['far', 'cloud', 'mine']));
        expect(picked.names).not.toContain('off-everywhere');
        await everywhere();
    }, 120_000);

    it('goes by the plugins turned off for a project or a chat', async () => {
        const plugins = getPluginService(dataDir);
        await plugins.setEnabled(plugin, 'project', false, 'repo');
        await plugins.setEnabled(plugin, 'chat', true, 'one');
        await plugins.setEnabled(GLOBAL_SKILLS_PLUGIN_ID, 'chat', false, 'two');
        // A sandbox's own plugin isn't installed here, so it can't be turned off through the service.
        const file = path.join(dataDir, 'plugins', 'state.json');
        const state = JSON.parse(fs.readFileSync(file, 'utf8')) as { enablement: { chats: Record<string, Record<string, boolean>> } };
        state.enablement.chats.two['boxed@x'] = false;
        fs.writeFileSync(file, JSON.stringify(state));
        expect((await both('repo', at('repo'))).names).not.toContain('plugged');
        expect((await both('repo', at('repo'), { chatId: 'one' })).names).toContain('plugged');
        expect((await both('repo', at('repo'), { chatId: 'two' })).names).not.toContain('mine');
        expect((await both('sandbox-sent', at('box'), { chatId: 'two' })).names).not.toContain('boxed');
        await both(undefined, at('repo'), { chatId: 'two' });
        // Without any skill there is nothing to put together.
        await both(undefined, at('missing'), { chatId: 'two' });
    }, 60_000);

    it('names every folder while plugins are off', async () => {
        pluginsEnabled = false;
        try {
            const { skillDirectories } = await both('repo', at('repo'));
            expect(skillDirectories![0]).toBe(path.join(at('repo'), SKILLS));
            expect(skillDirectories!.length).toBeGreaterThan(4);
            await everywhere();
            expect((await both('sandbox-sent', at('box'))).error).toBe('Remote sandbox plugins require plugins.enabled on this server');
        } finally {
            pluginsEnabled = true;
        }
    }, 120_000);

    it('fails when a sandbox\'s plugins can\'t be used', async () => {
        const saved = path.join(dataDir, 'repos', 'sandbox-broken');
        await saveSandboxPluginSnapshot(dataDir, 'sandbox-broken', { globalEnabled: true, globalDisabledSkills: [], globalSkills: [], plugins: [] });
        const files: string[] = [];
        const walk = (folder: string) => {
            for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {entry.isDirectory() ? walk(path.join(folder, entry.name)) : files.push(path.join(folder, entry.name));}
        };
        walk(saved);
        for (const file of files) {fs.writeFileSync(file, '{broken');}
        expect((await both('sandbox-broken', at('box'))).error).toBeTruthy();
    }, 60_000);
});
