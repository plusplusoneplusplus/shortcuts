/**
 * The `coc` command line in coc-server (COC_CLI_OWNER=server) must be the same
 * as in Node: help, mistakes, output on both streams, exit codes and the files
 * it leaves. Each scenario runs the built `coc` twice, once for each owner,
 * from the same start in folders of its own. Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Command } from 'commander';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProgram } from '../../src/cli';
import { builtCocServer, rustFrontUnavailable } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();
const COC = path.resolve(__dirname, '../../dist/index.js');

type Owner = 'node' | 'server';
interface Ended { stdout: string; stderr: string; code: number }

function run(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Ended> {
    return new Promise((resolve, reject) => {
        execFile(file, args, { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') {reject(error); return;}
            resolve({ stdout, stderr, code: error ? Number(error.code) : 0 });
        });
    });
}

/** A home and a workspace for one owner. */
class Side {
    readonly root: string;
    constructor(readonly owner: Owner) {
        this.root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-cli-')));
        for (const folder of ['home/.coc', 'work', 'source']) {fs.mkdirSync(path.join(this.root, folder), { recursive: true });}
    }
    write(file: string, text: string): void {
        const target = path.join(this.root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
    }
    /** What `coc <args>` did, without this side's folder and times in it. */
    async coc(args: string[]): Promise<Ended> {
        const home = path.join(this.root, 'home');
        const { COC_DATA_DIR: _dataDir, ...rest } = process.env;
        const ended = await run(process.execPath, [COC, ...args], {
            cwd: path.join(this.root, 'work'),
            env: { ...rest, HOME: home, USERPROFILE: home, COC_SECRET_STORE: 'file', COC_CLI_OWNER: this.owner, COC_SERVER_BIN: builtCocServer() },
        });
        return { ...ended, stdout: this.plain(ended.stdout), stderr: this.plain(ended.stderr) };
    }
    /** Every file with its content. */
    files(): Record<string, string> {
        const names = (fs.readdirSync(this.root, { recursive: true }) as string[]).sort();
        return Object.fromEntries(names
            .filter(name => !name.endsWith('.lock') && fs.statSync(path.join(this.root, name)).isFile())
            .map(name => [name, this.plain(fs.readFileSync(path.join(this.root, name), 'utf8'))]));
    }
    private plain(text: string): string {
        const escaped = JSON.stringify(this.root).slice(1, -1);
        return text.split(escaped).join('<root>').split(this.root).join('<root>').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>');
    }
    remove(): void { fs.rmSync(this.root, { recursive: true, force: true }); }
}

/** Every command, the program first, with the words that name it. */
function commands(command: Command, words: string[] = []): { command: Command; words: string[] }[] {
    return [{ command, words }, ...command.commands.flatMap(sub => commands(sub, [...words, sub.name()]))];
}

describe.skipIf(why !== undefined)(`Rust front command line${why ? ` [skipped: ${why}]` : ''}`, () => {
    const program = why ? undefined : createProgram();

    it.each([undefined, 50, 140])('has the help of every command, %s columns wide', async width => {
        const all = commands(program!);
        expect(all.length).toBeGreaterThan(25);
        const wide = width ? ['--stdout-columns', String(width)] : [];
        await Promise.all(all.map(async ({ command, words }) => {
            command.configureOutput({ getOutHelpWidth: () => width ?? 80, getOutHasColors: () => false });
            const rust = await run(builtCocServer(), ['coc', '--coc-version', '0', ...wide, '--', ...words, '--help']);
            expect(rust, words.join(' ')).toEqual({ stdout: command.helpInformation(), stderr: '', code: 0 });
        }));
    });

    it('refuses a command it does not have instead of running it in Node', async () => {
        const answer = await run(builtCocServer(), ['coc', '--', 'queue', 'list']);
        expect(answer).toEqual({ stdout: '', stderr: 'Error: coc queue list is not in coc-server yet\n', code: 1 });
    });

    describe('scenarios', () => {
        let sides: Side[];
        beforeAll(() => { sides = [new Side('node'), new Side('server')]; });
        afterAll(() => { sides.forEach(side => side.remove()); });

        const everywhere = (file: string, text: string) => sides.forEach(side => side.write(file, text));
        /** Both owners' answer to `coc <line>`, which must be one; `<root>` is each side's folder. */
        async function same(line: string): Promise<Ended> {
            const [node, rust] = await Promise.all(sides.map(side => side.coc(line.split(' ').filter(Boolean).map(word => word.replace('<root>', side.root)))));
            expect(rust, line).toEqual(node);
            expect(sides[1].files(), line).toEqual(sides[0].files());
            return rust;
        }

        it('words mistakes alike', async () => {
            for (const line of [
                'skills', 'skills help', 'skills help list', 'skills help nothing', 'skills lst', 'skills zzzzzz', 'skills --gobal', 'skills list --gobal',
                'skills list --verison', 'skills list -x', 'skills list extra', 'skills list -w', 'skills install', 'skills install a b', 'skills list --version', 'skills -V',
                'skills list -- --all', 'plugin', 'plugins instal x', 'plugin marketplace', 'plugin marketplace ad', 'plugin enable', 'plugin remove --force x',
                'plugin list -h', 'plugins uninstall --help',
            ]) {await same(line);}
        });

        it('manages skills', async () => {
            const skill = (name: string, version?: string) => `---\nname: ${name}\ndescription: Does ${name} things — 你好\n${version ? `metadata:\n  version: ${version}\n` : ''}---\n\n# ${name}\n`;
            for (const name of ['alpha', 'a-much-longer-name', 'gamma']) {everywhere(`source/skills/${name}/SKILL.md`, skill(name, '1.2.0'));}
            everywhere('source/skills/alpha/scripts/run.sh', 'echo hi\n');
            everywhere('source/none/readme.md', 'nothing');

            expect((await same('skills list')).stdout).toContain('No skills installed in');
            for (const line of ['skills list -g', 'skills list --all', 'skills check-updates', 'skills delete alpha', 'skills delete ../../x']) {await same(line);}
            expect((await same('skills install <root>/source/skills')).stdout).toContain('✔ Installed: a-much-longer-name');
            for (const line of [
                'skills install <root>/source/skills', 'skills install ../source/skills --replace --select=alpha,gamma', 'skills install <root>/source/skills --select nope',
                'skills install <root>/source/none', 'skills install <root>/missing', 'skills install what', 'skills install https://github.com/x', 'skills install https://clawhub.ai/x',
                'skills install <root>/source/skills -g --select alpha', 'skills install-bundled nope', 'skills list', 'skills list -w <root>/source',
            ]) {await same(line);}

            const bundled = (await same('skills install-bundled -g')).stdout.match(/Installed: (\S+)/g)!.map(line => line.split(' ')[1]);
            expect(bundled.length).toBeGreaterThan(2);
            await same(`skills install-bundled ${bundled[0]} -g`);
            await same(`skills install-bundled ${bundled[0]} ${bundled[1]} --replace -g`);
            expect((await same('skills check-updates')).code).toBe(0);
            for (const [name, version] of [[bundled[0], '0.0.0'], [bundled[1], undefined], [bundled[2], '999.0.0']] as const) {
                everywhere(`home/.coc/skills/${name}/SKILL.md`, skill(name, version));
            }
            expect((await same('skills check-updates')).code).toBe(1);
            expect((await same('skills list -g')).stdout).toContain('available');
            expect((await same('skills list --all')).stdout).toContain('repo');
            expect((await same('skills delete alpha')).stdout).toBe('✔ Deleted skill: alpha\n');
            await same(`skills delete ${bundled[0]} --global`);
            await same('skills list --all');
        });

        it('fails alike when a folder cannot be made', async () => {
            sides.forEach(side => fs.renameSync(path.join(side.root, 'home/.coc/skills'), path.join(side.root, 'home/.coc/kept')));
            everywhere('home/.coc/skills', 'a file');
            expect((await same('skills install-bundled -g')).code).toBe(1);
        });

        it('manages plugins', async () => {
            const plugin = (version: string, more = '') => `{"name":"tools","version":"${version}","description":"Tools"${more}}`;
            everywhere('source/market/.claude-plugin/marketplace.json', JSON.stringify({
                name: 'local-market', owner: { name: 'me' },
                plugins: [
                    { name: 'tools', source: './tools', description: 'Some tools', version: '1.0.0' },
                    { name: 'plain', source: './plain' },
                    { name: 'odd', source: { source: 'npm', package: 'odd' } },
                ],
            }));
            everywhere('source/market/tools/.claude-plugin/plugin.json', plugin('1.0.0'));
            everywhere('source/market/tools/.mcp.json', '{"mcpServers":{"one":{"command":"x"},"two":{"command":"y"}}}');
            everywhere('source/market/tools/hooks/hooks.json', '{"hooks":{}}');
            everywhere('source/market/tools/bin/tool', '#!/bin/sh\n');
            everywhere('source/market/plain/skills/p/SKILL.md', '# p\n');
            everywhere('source/direct/.claude-plugin/plugin.json', '{"name":"direct-one"}');
            everywhere('source/direct/skills/d/SKILL.md', '# d\n');

            for (const line of [
                'plugin list', 'plugin marketplace list', 'plugin browse', 'plugin browse nope', 'plugin update', 'plugin marketplace refresh',
                'plugin marketplace add <root>/missing', 'plugin marketplace add not-a-spec',
            ]) {await same(line);}
            expect((await same('plugin marketplace add ../source/market')).stdout).toBe('Added marketplace local-market (3 plugins)\n');
            for (const line of ['plugin marketplace list', 'plugins browse', 'plugin browse local-market', 'plugin install nope@local-market', 'plugin install odd@local-market']) {await same(line);}
            expect((await same('plugin install tools@local-market')).stdout).toContain('Runs on this machine: hooks, MCP servers (one, two)');
            for (const line of [
                'plugin install plain@local-market', 'plugin install <root>/source/direct', 'plugin install tools@local-market', 'plugin browse', 'plugin list',
                'plugin disable tools@local-market', 'plugin enable tools@local-market --project p1', 'plugin disable plain@local-market --chat c1 --project p1',
                'plugin enable nope@nowhere', 'plugin list', 'plugin marketplace remove local-market', 'plugin marketplace remove nope',
            ]) {await same(line);}
            everywhere('source/market/tools/.claude-plugin/plugin.json', plugin('2.0.0'));
            for (const line of ['plugin marketplace refresh', 'plugin marketplace refresh local-market', 'plugin update', 'plugin update --all', 'plugin update tools@local-market', 'plugin update nope@x', 'plugin list']) {await same(line);}
            for (const line of ['plugin remove plain@local-market --delete-data', 'plugin uninstall nope@x', 'plugin marketplace remove local-market --force', 'plugin list']) {await same(line);}
        });

        it('lists plugins from GitHub, and stops at an account that is not signed in', async () => {
            const components = { skills: [], agents: [], commands: [], mcpServers: [], hooks: false, lspServers: false, bin: false };
            const installed = (name: string, more: object) => ({
                id: `${name}@far`, name, marketplace: 'far', source: { kind: 'github', host: 'github.com', owner: 'o', repo: name, sha: 'a'.repeat(40) }, dir: `/x/${name}`,
                installedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', manifest: { name, format: 'claude', components, providers: ['claude', 'copilot'] }, ...more,
            });
            everywhere('home/.coc/plugins/state.json', JSON.stringify({
                version: 1,
                marketplaces: [
                    { name: 'far', source: { kind: 'github', host: 'github.com', owner: 'o', repo: 'r', ref: 'dev' }, sha: '0123456789abcdef', fetchedAt: '2026-01-01T00:00:00.000Z', catalog: [] },
                    { name: 'far2', source: { kind: 'github', host: 'github.com', owner: 'o', repo: 'r2' }, fetchedAt: '2026-01-01T00:00:00.000Z', catalog: [] },
                ],
                plugins: [
                    installed('one', { version: '1.0', update: { version: '2.0', needsConfirm: true } }),
                    installed('two', { update: { sha: 'b'.repeat(40) } }),
                    installed('three', { manifest: { name: 'three', format: 'codex', components, providers: [] } }),
                ],
                enablement: { global: { 'two@far': false }, projects: {}, chats: {} }, settings: { autoUpdate: false },
            }));
            expect((await same('plugin marketplace list')).stdout).toBe('far  o/r#dev  0 plugins  @0123456\nfar2  o/r2  0 plugins\n');
            expect((await same('plugin list')).stdout).toContain('one@far 1.0  enabled  claude, copilot  update available (2.0), adds hooks or servers');

            everywhere('home/.coc/accounts.json', JSON.stringify({
                version: 1, accounts: [{ id: 'gh-me', provider: 'github', host: 'github.com', login: 'me', source: 'pat', addedAt: '2026-01-01T00:00:00Z' }],
                defaults: { 'github.com': 'me' }, rules: [], bindings: [],
            }));
            // Node reads the token store through the SDK addon, which not every build has: its text, not its run.
            expect(await sides[1].coc(['plugin', 'marketplace', 'add', 'acme/private'])).toEqual({
                stdout: '', code: 1,
                stderr: 'Error: This repo uses the github.com account "me" (its token is missing or has ended), which is not signed in on this server. Sign in under Settings > Accounts.\n',
            });
        });
    });
});
