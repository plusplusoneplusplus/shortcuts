/**
 * Listing, reading, installing, turning off and deleting skills and the folders
 * they are read from must give the same answers and the same files whichever
 * way a call comes: straight to coc-server, or through its Node server
 * (`?node`), as from a phone. Two fronts start from the same folders and get
 * the same requests; the snapshot keeps the answers. Slash commands are Node's
 * on the first. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GLOBAL_WORKSPACE_ID } from '@plusplusoneplusplus/coc-native';
import { getBundledSkillsPath, SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { ChatService, ExtensionService } from '@plusplusoneplusplus/coc-api';
import { expectLogged } from './answer-log';
import { addChat } from './front-chats';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const why = rustFrontUnavailable();

type Body = Record<string, unknown>;
interface Listed { id: string; name: string; enabled?: boolean; installed?: boolean; origin?: string; path?: string; skillReadError?: string }
interface Answer { extensions?: Listed[]; results?: { name: string; action: string; reason?: string }[]; extension?: Listed; commands?: { name: string }[]; skillConflicts?: Body[]; code?: string; message?: string }
interface Side { base: string; front: RustFront; store: SqliteProcessStore; byFront: boolean }

const SKILLS = '.github/skills';
const COMES_WITH_COC = fs.readdirSync(getBundledSkillsPath());
/** This checkout, where the bundled skills are: another folder on every machine. */
const CHECKOUT = path.resolve(__dirname, '../../../..');
const skillText = (name: string, more = '') => `---\nname: ${name}\ndescription: "Does ${name} é"\nversion: 1.2.0\nvariables: [a, b]\n${more}---\n\n# ${name}\n\nThe body.\n`;

describe.skipIf(why !== undefined)(`Rust front skills${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let node: Side;
    let rust: Side;

    const write = (file: string, text: string | Buffer) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };
    /** Without what differs between the two sides: their folders. */
    const plain = (side: Side, text: string) => [side.front.dataDir, side.base].reduce(
        (all, folder, i) => all.replaceAll(JSON.stringify(folder).slice(1, -1), i ? '<base>' : '<data>').replaceAll(folder, i ? '<base>' : '<data>'), text);

    async function start(name: string, owner: string): Promise<Side> {
        const base = path.join(dir, name);
        const at = (...parts: string[]) => path.join(base, ...parts);
        for (const [skill, text] of Object.entries({ own: skillText('own'), shared: skillText('shared'), plain: 'No header.\n', broken: '---\nname: [\n---\nx' })) {
            write(at('repo', SKILLS, skill, 'SKILL.md'), text);
        }
        write(at('repo', SKILLS, 'own', 'references', 'notes.md'), 'Notes é\n');
        write(at('repo', SKILLS, 'own', 'scripts', 'run.sh'), 'echo hi\n');
        write(at('repo', SKILLS, 'own', 'big.txt'), Buffer.alloc(1024 * 1024 + 1, 'x'));
        write(at('repo', SKILLS, 'own', 'raw.bin'), Buffer.from([0x61, 0xff, 0xc3, 0x28]));
        write(at('repo', SKILLS, 'not-a-skill', 'README.md'), 'x');
        write(at('repo', 'tools', 'extra', 'SKILL.md'), skillText('extra'));
        write(at('second', SKILLS, 'member', 'SKILL.md'), skillText('member'));
        write(at('second', SKILLS, 'shared', 'SKILL.md'), skillText('shared'));
        write(at('more', 'far', 'SKILL.md'), skillText('far'));
        write(at('more', 'shared', 'SKILL.md'), skillText('shared'));
        write(at('single', 'SKILL.md'), skillText('single'));
        write(at('source', 'one', 'SKILL.md'), skillText('one'));
        write(at('source', 'one', 'scripts', 'one.sh'), 'echo one\n');
        write(at('source', 'two', 'SKILL.md'), skillText('two'));
        fs.mkdirSync(at('empty'));
        const home = at('home');
        write(path.join(home, 'OneDrive', '.github', 'skills', 'cloud', 'SKILL.md'), skillText('cloud'));
        // Stands in for GitHub: o/r has one skill, o/gone does not exist.
        const files = JSON.stringify([{ name: 'hub', path: 'skills/hub', type: 'dir' }]);
        const file = JSON.stringify([{ name: 'SKILL.md', path: 'skills/hub/SKILL.md', type: 'file', download_url: null }]);
        const content = JSON.stringify({ name: 'SKILL.md', type: 'file', encoding: 'base64', content: Buffer.from(skillText('hub')).toString('base64') });
        write(at('bin', 'gh'), `#!/bin/sh
case "$*" in
  *--version*) echo "gh version 2.0.0" ;;
  *gone*) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  *hub/SKILL.md*) printf '%s' '${content}' ;;
  *skills/hub*) printf '%s' '${file}' ;;
  *) printf '%s' '${files}' ;;
esac
`);
        fs.chmodSync(at('bin', 'gh'), 0o755);
        const front = await startRustFront('127.0.0.1', {
            COC_SERVICE_OWNER_CHAT_SERVICE: owner, COC_STORE_OWNER_SETTINGS: 'server', COC_STORE_OWNER_SQLITE: 'server',
            HOME: home, USERPROFILE: home, PATH: `${at('bin')}${path.delimiter}${process.env.PATH}`,
        }, false, undefined, ['  globalExtraFolders: []', 'mine: kept']);
        write(path.join(front.dataDir, 'skills', 'mine', 'SKILL.md'), skillText('mine'));
        write(path.join(front.dataDir, 'skills', 'shared', 'SKILL.md'), skillText('shared'));
        // Names that sort by more than their bytes, and one that is a command's.
        for (const name of ['Zed', 'écrit', 'eager', 'a-b', 'ab', 'a_b', 'model', 'x10', 'x9']) {write(path.join(front.dataDir, 'skills', name, 'SKILL.md'), skillText(name));}
        write(path.join(front.dataDir, 'preferences.json'), '{"theirs":1,"global":{"theme":"dark"}}');
        const store = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        for (const id of ['repo', 'second']) {await store.registerWorkspace({ id, name: id, rootPath: at(id) });}
        return { base, front, store, byFront: owner === 'server' };
    }

    /** Every file a change may touch, but not the big ones' content. */
    async function kept(side: Side): Promise<unknown> {
        const files: Record<string, string> = {};
        const walk = (folder: string) => {
            for (const entry of fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : []) {
                const full = path.join(folder, entry.name);
                if (entry.isDirectory()) {files[plain(side, full)] = 'folder'; walk(full);} else {files[plain(side, full)] = plain(side, fs.readFileSync(full, 'latin1').slice(0, 4000));}
            }
        };
        for (const folder of ['repo', 'more', 'single', 'source', 'home/OneDrive']) {walk(path.join(side.base, folder));}
        walk(path.join(side.front.dataDir, 'skills'));
        for (const file of [path.join(side.front.dataDir, 'preferences.json'), path.join(side.front.dataDir, 'config.yaml')]) {files[plain(side, file)] = plain(side, fs.readFileSync(file, 'utf8'));}
        const repo = (await side.store.getWorkspaces()).find(w => w.id === 'repo')!;
        return { files, off: repo.disabledSkills, folders: repo.extraSkillFolders?.map(f => plain(side, f)) };
    }

    /** Not one of the skills that come with CoC, which change with it. */
    const own = (extension?: Listed) => !COMES_WITH_COC.includes(extension?.name ?? '');
    let log: string[] = [];
    beforeEach(() => { log = []; });
    // Paths and errors read differently on Windows.
    afterEach(() => expectLogged(log));
    const filled = (side: Side, body: Body) => JSON.parse(JSON.stringify(body).replaceAll('<base>', JSON.stringify(side.base).slice(1, -1)).replaceAll('<data>', JSON.stringify(side.front.dataDir).slice(1, -1))) as Body;
    /** Asks both servers, which must answer alike and leave the same files. */
    async function same(method: string, body: Body, code?: string, service: typeof ExtensionService | typeof ChatService = ExtensionService): Promise<Answer> {
        const asked = `${method} ${JSON.stringify(body)}`;
        const ask = async (side: Side) => {
            const answer = await oneServiceAnswer(side.front.url, service, method, filled(side, body), !side.byFront);
            expect(answer.byFront, asked).toBe(side.byFront);
            return { status: answer.status, body: plain(side, JSON.stringify(answer.body)) };
        };
        const [fromNode, fromRust] = [await ask(node), await ask(rust)];
        expect({ ...fromRust, body: JSON.parse(fromRust.body) }, asked).toEqual({ ...fromNode, body: JSON.parse(fromNode.body) });
        expect(fromRust.body, asked).toBe(fromNode.body);
        expect(await kept(rust), asked).toEqual(await kept(node));
        const answer = JSON.parse(fromNode.body) as Answer;
        expect(answer.code, asked).toBe(code);
        const shown = JSON.stringify({ ...answer, extensions: answer.extensions?.filter(own), extension: own(answer.extension) ? answer.extension : undefined });
        log.push(`${asked}\n${shown.replaceAll(CHECKOUT, '<checkout>')}`);
        return answer;
    }
    const list = async (repoId = '', more: Body = {}) => (await same('listExtensions', { kinds: ['EXTENSION_KIND_SKILL'], repoId, ...more })).extensions ?? [];
    const folders = async (repoId = '') => (await same('listExtensions', { kinds: ['EXTENSION_KIND_SKILL_FOLDER'], repoId })).extensions ?? [];
    const names = (extensions: Listed[]) => extensions.map(e => e.name);
    const install = (body: Body, code?: string) => same('installExtension', { kind: 'EXTENSION_KIND_SKILL', ...body }, code);
    const addFolder = (source: string, repoId = '', code?: string) => same('installExtension', { kind: 'EXTENSION_KIND_SKILL_FOLDER', source, repoId }, code);
    const update = (extension: Body, updateMask: string, repoId = '', code?: string) => same('updateExtension', { extension, updateMask, repoId }, code);
    const commands = async (body: Body, code?: string) => (await same('listCommands', body, code, ChatService)).commands ?? [];
    const remove = (id: string, repoId = '', code?: string) => same('deleteExtension', { id, repoId }, code);

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-front-skills-')));
        [node, rust] = await Promise.all([start('n', 'node'), start('r', 'server')]);
    }, 180_000);
    afterAll(async () => {
        await Promise.all([node, rust].map(async side => { side?.store.close(); await side?.front.close(); }));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('lists skills and folders', async () => {
        expect(names(await list('repo'))).toEqual(expect.arrayContaining(['own', 'shared', 'plain', 'broken', 'mine', 'cloud']));
        expect(names(await list())).toEqual(expect.arrayContaining(['mine', 'shared']));
        expect((await list('repo', { available: true })).some(e => e.origin === 'SKILL_ORIGIN_BUNDLED')).toBe(true);
        await list('', { available: true });
        expect(names(await list('', { globalSkillSources: true }))).toContain('cloud');
        await list('repo', { globalSkillSources: true });
        expect((await folders('repo')).length).toBeGreaterThan((await folders()).length - 1);
        const { skillConflicts } = await same('listExtensions', { kinds: ['EXTENSION_KIND_SKILL', 'EXTENSION_KIND_SKILL_FOLDER'], repoId: 'repo', skillConflicts: true });
        expect(skillConflicts).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'shared' })]));
        await same('listExtensions', { kinds: ['EXTENSION_KIND_SKILL'], repoId: 'none' }, 'not_found');
        // In both encodings, down to the bytes.
        for (const repoId of ['', 'repo']) {
            await sameServiceAnswer(rust.front.url, ExtensionService, 'listExtensions', { kinds: ['EXTENSION_KIND_SKILL', 'EXTENSION_KIND_SKILL_FOLDER'], repoId, available: true, skillConflicts: true, globalSkillSources: true });
        }
    }, 60_000);

    it('reads one skill, its files and one folder', async () => {
        const get = (id: string, repoId = '', filePath = '', code?: string) => same('getExtension', { id, repoId, filePath }, code);
        for (const name of ['own', 'shared', 'plain', 'broken', 'mine', 'cloud']) {await get(`skill:${name}`, 'repo');}
        for (const name of ['mine', 'cloud', 'canvas']) {await get(`skill:${name}`);}
        for (const file of ['SKILL.md', 'references/notes.md', './scripts/../scripts/run.sh', 'raw.bin']) {await get('skill:own', 'repo', file);}
        await get('skill:own', 'repo', 'big.txt', 'invalid_argument');
        await get('skill:own', 'repo', 'references', 'invalid_argument');
        await get('skill:own', 'repo', '../shared/SKILL.md', 'invalid_argument');
        await get('skill:own', 'repo', '/etc/hosts', 'invalid_argument');
        await get('skill:own', 'repo', 'none.md', 'not_found');
        await get('skill:none', 'repo', '', 'not_found');
        await get('skill:none', '', '', 'not_found');
        await get('skill:own', 'none', '', 'not_found');
        for (const name of ['..', 'a/b', 'a\\b', '.']) {await get(`skill:${name}`, 'repo', '', 'invalid_argument');}
        await get(`skill-folder:<data>${path.sep}skills`);
        await get('skill-folder:/none', 'repo', '', 'not_found');
    }, 60_000);

    it('lists the same slash commands', async () => {
        for (const side of [node, rust]) {
            for (const [id, workspace] of [['in-repo', 'repo'], ['in-project', 'group-1'], ['in-none', GLOBAL_WORKSPACE_ID], ['in-gone', 'gone']]) {await addChat(side.store, id, workspace, {});}
        }
        expect(await commands({})).toHaveLength((await list()).filter(e => e.enabled).length + 1);
        const ofRepo = await commands({ repoId: 'repo' });
        expect(ofRepo).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'own', kind: 'COMMAND_KIND_SKILL' })]));
        expect(await commands({ chatId: 'in-repo', repoId: 'none' })).toEqual(ofRepo);
        await commands({ repoId: 'repo', projectId: 'group-1' });
        for (const chatId of ['in-project', 'in-none']) {await commands({ chatId });}
        await commands({ chatId: 'in-gone' }, 'not_found');
        await commands({ chatId: 'none' }, 'not_found');
        await commands({ repoId: 'none' }, 'not_found');
        for (const repoId of ['', 'repo']) {await sameServiceAnswer(rust.front.url, ChatService, 'listCommands', { repoId });}
    }, 60_000);

    it('adds and removes folders', async () => {
        await addFolder('tools', 'repo');
        await addFolder(' tools ', 'repo');
        await addFolder('<base>/more', 'repo');
        await addFolder('<base>/missing', 'repo');
        expect(names(await list('repo'))).toEqual(expect.arrayContaining(['extra', 'far']));
        await same('getExtension', { id: 'skill:extra', repoId: 'repo' });
        await same('getExtension', { id: 'skill-folder:tools', repoId: 'repo' });
        await folders('repo');
        await remove('skill-folder:tools', 'repo');
        await remove('skill-folder:tools', 'repo', 'not_found');
        await remove('skill-folder:<base>/missing', 'repo');

        for (const folder of ['<base>/more', '<base>/single', '<base>/empty', '~/nowhere', 'relative/folder']) {await addFolder(folder);}
        await addFolder('<base>/more');
        await folders();
        await folders('repo');
        await list('repo');
        expect(names(await list('', { globalSkillSources: true }))).toEqual(expect.arrayContaining(['far', 'single']));
        await same('getExtension', { id: 'skill:single' });
        await remove(`skill-folder:<base>${path.sep}home${path.sep}nowhere`);
        await remove('skill-folder:relative/folder');
        await remove('skill-folder:<base>/none', '', 'not_found');
        await addFolder('  ', '', 'invalid_argument');
        await addFolder('x', 'none', 'not_found');
    }, 60_000);

    it('finds default folders or not', async () => {
        await update({ autoDetect: 'EXTENSION_SETTING_OFF' }, 'autoDetect');
        expect(names(await list('repo'))).not.toContain('cloud');
        await folders();
        await update({ autoDetect: 'EXTENSION_SETTING_ON' }, 'autoDetect');
        expect(names(await list('repo'))).toContain('cloud');
        await update({}, 'autoDetect', '', 'invalid_argument');
    }, 60_000);

    it('turns skills off and on', async () => {
        const [off, on] = ['EXTENSION_SETTING_OFF', 'EXTENSION_SETTING_ON'];
        expect((await commands({ repoId: 'repo' })).map(c => c.name)).toEqual(expect.arrayContaining(['compact', 'own']));
        const { extension } = await update({ id: 'skill:own', repoSetting: off }, 'repoSetting', 'repo');
        expect(extension?.enabled).toBeUndefined();
        expect((await commands({ repoId: 'repo' })).map(c => c.name)).not.toContain('own');
        await update({ id: 'skill:mine', globalSetting: off }, 'globalSetting');
        await update({ id: 'skill:shared', globalSetting: off }, 'globalSetting', 'repo');
        await update({ id: 'skill:mine', globalSetting: on, repoSetting: off }, 'globalSetting,repoSetting', 'repo');
        await update({ id: 'skill:not-here', globalSetting: off, repoSetting: off }, 'globalSetting,repoSetting', 'repo');
        expect((await list('repo')).find(e => e.name === 'not-here')?.installed).toBeUndefined();
        await list();
        await same('getExtension', { id: 'skill:own', repoId: 'repo' });
        await same('listExtensions', { kinds: ['EXTENSION_KIND_SKILL'], repoId: 'repo', skillConflicts: true });
        for (const name of ['own', 'mine', 'not-here']) {await update({ id: `skill:${name}`, repoSetting: on }, 'repoSetting', 'repo');}
        for (const name of ['shared', 'not-here']) {await update({ id: `skill:${name}`, globalSetting: on }, 'globalSetting');}

        await update({ id: 'skill:own', repoSetting: off }, 'repoSetting', '', 'invalid_argument');
        await update({ id: 'skill:own' }, '', 'repo', 'invalid_argument');
        await update({ id: 'skill:own', body: 'x' }, 'body', 'repo', 'invalid_argument');
        await update({ id: 'skill:a/b', repoSetting: off }, 'repoSetting', 'repo', 'invalid_argument');
        await update({ id: 'skill:own', repoSetting: off }, 'repoSetting', 'none', 'not_found');
        await update({ id: 'skill:none', globalSetting: off }, 'globalSetting', 'repo', 'not_found');
        await update({ id: 'skill:none', globalSetting: on }, 'globalSetting');
        await update({ id: 'skill-folder:x' }, 'path', '', 'invalid_argument');
    }, 60_000);

    it('installs and deletes skills', async () => {
        expect(names((await install({ source: 'bundled', dryRun: true })).extensions!)).toContain('canvas');
        for (const repoId of ['', 'repo']) {
            expect((await install({ source: 'bundled', names: ['canvas', 'delegate'], repoId })).results).toHaveLength(2);
            await install({ source: 'bundled', names: ['canvas'], repoId });
            await install({ source: 'bundled', names: ['canvas'], replace: true, repoId });
            await install({ source: '<base>/source', dryRun: true, repoId });
            expect((await install({ source: '<base>/source', names: ['one'], repoId })).extensions).toHaveLength(1);
            await install({ source: '<base>/source', repoId });
            await install({ source: '<base>/source', replace: true, repoId });
            await install({ source: '<base>/source/two', replace: true, repoId });
            await list(repoId, { available: true });
        }
        await install({ source: 'bundled', names: ['no-such-skill'] });
        await install({ source: './tools', repoId: 'repo', dryRun: true });
        await install({ source: '', repoId: 'repo' }, 'invalid_argument');
        await install({ source: '<base>/empty' }, 'invalid_argument');
        await install({ source: '<base>/none' }, 'invalid_argument');
        await install({ source: 'not a source' }, 'invalid_argument');
        await install({ source: 'bundled', repoId: 'none' }, 'not_found');

        for (const repoId of ['', 'repo']) {
            await remove('skill:one', repoId);
            await remove('skill:one', repoId, 'not_found');
        }
        await remove('skill:cloud', 'repo', 'not_found');
        await remove('skill:not-a-skill', 'repo', 'not_found');
        await remove('skill:..', 'repo', 'invalid_argument');
        await remove('skill:own', 'none', 'not_found');
        await list('repo');
    }, 90_000);

    it.skipIf(process.platform === 'win32')('installs skills from GitHub', async () => {
        const source = 'https://github.com/o/r/tree/main/skills';
        expect(names((await install({ source, dryRun: true })).extensions!)).toEqual(['hub']);
        expect((await install({ source, repoId: 'repo' })).results).toMatchObject([{ name: 'hub', action: 'INSTALL_ACTION_INSTALLED' }]);
        await install({ source, repoId: 'repo' });
        await install({ source: 'https://github.com/o/gone/tree/main/skills' }, 'invalid_argument');
    }, 60_000);

    it('gives a project its repos\' skills', async () => {
        for (const { front } of [node, rust]) {
            const res = await fetch(`${front.url}/rpc/coc.v1.ProjectService/CreateProject`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Both', repoIds: ['repo', 'second'] }),
            });
            expect(res.status).toBe(200);
        }
        const ids = await Promise.all([node, rust].map(async ({ store }) => (await store.getWorkspaces()).find(w => w.id.startsWith('group-'))!.id));
        expect(ids[1]).toBe(ids[0]);
        const skills = await list(ids[0]);
        expect(skills.find(e => e.name === 'member')).toMatchObject({ origin: 'SKILL_ORIGIN_PROJECT_REPO' });
        await folders(ids[0]);
        await same('getExtension', { id: 'skill:member', repoId: ids[0] });
        await same('listExtensions', { kinds: ['EXTENSION_KIND_SKILL'], repoId: ids[0], skillConflicts: true });
    }, 60_000);

    it('keeps every change made at the same time', async () => {
        const { front } = rust;
        const ask = async (method: string, body: Body) => expect((await oneServiceAnswer(front.url, ExtensionService, method, body)).status).toBe(200);
        const many = Array.from({ length: 8 }, (_, i) => `at-once-${i}`);
        await Promise.all(many.flatMap(name => [
            ask('updateExtension', { extension: { id: `skill:${name}`, globalSetting: 'EXTENSION_SETTING_OFF' }, updateMask: 'globalSetting' }),
            ask('updateExtension', { extension: { id: `skill:${name}`, repoSetting: 'EXTENSION_SETTING_OFF' }, updateMask: 'repoSetting', repoId: 'repo' }),
            ask('installExtension', { kind: 'EXTENSION_KIND_SKILL_FOLDER', source: `/${name}` }),
        ]));
        const state = JSON.stringify(await kept(rust));
        for (const name of many) {expect(state.split(name).length - 1, name).toBe(3);}
    }, 60_000);
});
