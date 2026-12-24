import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PluginService, PluginSourceAccessError, pluginSourceUrl } from '../../../src/server/plugins';
import { AccountNotSignedInError } from '../../../src/server/accounts/accounts-service';
import { fakeGitHub, sha, type FakeRepo, type TarFile } from './fake-github';

const claudePlugin = (name: string, extra: Record<string, TarFile> = {}, version?: string, prefix = ''): Record<string, TarFile> => ({
    [`${prefix}.claude-plugin/plugin.json`]: JSON.stringify({ name, ...(version ? { version } : {}) }),
    [`${prefix}skills/${name}-skill/SKILL.md`]: `---\nname: ${name}-skill\n---`,
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [`${prefix}${k}`, v])),
});

const marketplaceJson = (plugins: unknown[]) => JSON.stringify({ name: 'team', owner: { name: 'Team' }, plugins });

describe('PluginService', () => {
    let dataDir: string;
    let repos: Record<string, FakeRepo>;
    let github: ReturnType<typeof fakeGitHub>;
    let tokens: Record<string, { token?: string; login?: string }>;
    let service: PluginService;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-plugins-'));
        repos = {
            // Private marketplace: one plugin inside it, one in its own private repo, one in a monorepo subfolder.
            'acme/market': {
                token: 'work-token',
                refs: { main: sha(1) },
                commits: {
                    [sha(1)]: {
                        '.claude-plugin/marketplace.json': marketplaceJson([
                            { name: 'inside', source: './plugins/inside', description: 'In the marketplace repo' },
                            { name: 'own-repo', source: { source: 'github', repo: 'acme/own-repo' } },
                            { name: 'mono', source: { source: 'git-subdir', url: 'acme/mono', path: 'tools/mono' } },
                            { name: 'gitlab', source: { source: 'url', url: 'https://gitlab.com/x/y.git' } },
                        ]),
                        ...claudePlugin('inside', {}, undefined, 'plugins/inside/'),
                    },
                },
            },
            'acme/own-repo': { token: 'work-token', refs: { main: sha(10) }, commits: { [sha(10)]: claudePlugin('own-repo') } },
            'acme/mono': { refs: { main: sha(20) }, commits: { [sha(20)]: { 'README.md': 'x', ...claudePlugin('mono', {}, undefined, 'tools/mono/') } } },
        };
        github = fakeGitHub(repos);
        tokens = { 'https://github.com/acme/market': { token: 'work-token', login: 'work' }, 'https://github.com/acme/own-repo': { token: 'work-token', login: 'work' } };
        service = new PluginService(dataDir, {
            tokenFor: async url => tokens[url] ?? {},
            fetch: github.fetch,
            now: () => new Date('2026-12-12T00:00:00Z'),
        });
    });

    afterEach(() => { fs.rmSync(dataDir, { recursive: true, force: true }); });

    it('adds a private marketplace with the resolved account and lists its catalog', async () => {
        const m = await service.addMarketplace('acme/market');
        expect(m).toMatchObject({ name: 'team', sha: sha(1), fetchedWith: 'work', source: { kind: 'github', owner: 'acme', repo: 'market' } });
        expect(github.calls.every(c => c.auth === 'Bearer work-token')).toBe(true);
        const catalog = await service.browse();
        expect(catalog.map(e => [e.id, e.supported, e.installed])).toEqual([
            ['inside@team', true, false], ['own-repo@team', true, false], ['mono@team', true, false], ['gitlab@team', false, false],
        ]);
        await expect(service.addMarketplace('https://github.com/acme/market')).rejects.toThrow(/already added/);
    });

    it('explains a private repo the connected accounts cannot read', async () => {
        tokens = {};
        const error = await service.addMarketplace('acme/market').catch(e => e);
        expect(error).toBeInstanceOf(PluginSourceAccessError);
        expect(error.message).toMatch(/No connected account can read acme\/market/);
        expect(await service.listMarketplaces()).toEqual([]);
    });

    it('reports an account that needs sign-in as it was thrown, without trying GitHub', async () => {
        const signedOut = new AccountNotSignedInError('github.com', 'work', 'not connected');
        const store = new PluginService(dataDir, { tokenFor: async () => { throw signedOut; }, fetch: github.fetch });
        expect(await store.addMarketplace('acme/market').catch(e => e)).toBe(signedOut);
        expect(github.calls).toEqual([]);
    });

    it('runs changes one at a time and keeps every one', async () => {
        await service.addMarketplace('acme/market');
        const results = await Promise.allSettled([
            service.install('inside@team'), service.install('nope@team'), service.install('mono@team'), service.setAutoUpdate(true), service.install('own-repo@team'),
        ]);
        expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
        expect((await service.list()).map(p => p.name)).toEqual(['inside', 'mono', 'own-repo']);
        expect(await service.settings()).toEqual({ autoUpdate: true });
    });

    it('keeps the installed files when the same commit is installed again', async () => {
        const { dir } = await service.install('acme/mono:tools/mono');
        await expect(service.install('acme/mono:tools/mono')).rejects.toThrow(/already installed/);
        expect(fs.existsSync(path.join(dir, 'skills', 'mono-skill', 'SKILL.md'))).toBe(true);
    });

    it('installs marketplace, own-repo and monorepo plugins pinned to their commits', async () => {
        await service.addMarketplace('acme/market');
        const inside = await service.install('inside@team');
        expect(inside).toMatchObject({ id: 'inside@team', source: { kind: 'marketplace', path: 'plugins/inside', sha: sha(1) }, manifest: { format: 'claude' } });
        expect(inside.dir).toBe(path.join(dataDir, 'plugins', 'cache', 'team', 'inside', sha(1).slice(0, 12)));
        expect(fs.existsSync(path.join(inside.dir, 'skills', 'inside-skill', 'SKILL.md'))).toBe(true);

        const own = await service.install('own-repo@team');
        expect(own.source).toMatchObject({ kind: 'github', owner: 'acme', repo: 'own-repo', sha: sha(10) });
        const mono = await service.install('mono@team');
        expect(fs.readdirSync(mono.dir).sort()).toEqual(['.claude-plugin', 'skills']);

        await expect(service.install('gitlab@team')).rejects.toThrow(/not support yet/);
        await expect(service.install('inside@team')).rejects.toThrow(/already installed/);
        await expect(service.install('nope@team')).rejects.toThrow(/not found/);
        expect((await service.browse('team')).filter(e => e.installed).map(e => e.name)).toEqual(['inside', 'own-repo', 'mono']);
    });

    it('previews what a catalog plugin adds without installing or keeping it', async () => {
        await service.addMarketplace('acme/market');
        expect((await service.preview('inside@team')).components.skills).toEqual(['inside-skill']);
        expect((await service.preview('mono@team')).components.skills).toEqual(['mono-skill']);
        expect(await service.list()).toEqual([]);
        expect(fs.existsSync(path.join(dataDir, 'plugins', 'cache'))).toBe(false);
        expect(fs.readdirSync(path.join(dataDir, 'plugins', 'tmp'))).toEqual([]);
        await expect(service.preview('gitlab@team')).rejects.toThrow(/not support yet/);
        await expect(service.preview('nope@team')).rejects.toThrow(/not found/);
    });

    it('previews from the file list without the tarball, and only once per commit', async () => {
        const files = repos['acme/mono'].commits[sha(20)];
        files['tools/mono/.mcp.json'] = JSON.stringify({ mcpServers: { db: {} } });
        files['tools/mono/hooks/hooks.json'] = '{}';
        files['tools/mono/bin/run/deep/tool.sh'] = 'x';
        files['skills/elsewhere/SKILL.md'] = 'x';
        await service.addMarketplace('acme/market');
        github.calls.length = 0;
        const preview = await service.preview('mono@team');
        expect(preview.components).toEqual({ skills: ['mono-skill'], agents: [], commands: [], mcpServers: ['db'], hooks: true, lspServers: false, bin: true });
        expect(github.calls.some(c => c.url.includes('/tarball/'))).toBe(false);
        github.calls.length = 0;
        expect(await service.preview('mono@team')).toEqual(preview);
        expect(github.calls.map(c => c.url)).toEqual(['https://api.github.com/repos/acme/mono/commits/HEAD']);
        // Installing lists the same contents from the real files.
        expect((await service.install('mono@team')).manifest).toEqual(preview);
    });

    it.each(['truncated', 'symlink'])('previews from the tarball when the file list is not enough (%s)', async why => {
        if (why === 'truncated') repos['acme/mono'].truncated = true;
        else repos['acme/mono'].commits[sha(20)]['tools/mono/skills/link'] = { symlink: 'mono-skill' };
        await service.addMarketplace('acme/market');
        github.calls.length = 0;
        expect((await service.preview('mono@team')).components.skills).toContain('mono-skill');
        expect(github.calls.some(c => c.url.includes('/tarball/'))).toBe(true);
    });

    it('goes by the marketplace name when the manifest name is not a folder name', async () => {
        repos['acme/own-repo'].commits[sha(10)] = claudePlugin('own-repo', { '.claude-plugin/plugin.json': '{"name":"github/own-repo"}' });
        await service.addMarketplace('acme/market');
        expect((await service.preview('own-repo@team')).name).toBe('own-repo');
        const installed = await service.install('own-repo@team');
        expect(installed).toMatchObject({ id: 'own-repo@team', manifest: { name: 'own-repo' } });
        expect(path.relative(dataDir, installed.dir).split(path.sep).slice(0, 4)).toEqual(['plugins', 'cache', 'team', 'own-repo']);
    });

    it('links a plugin to its folder on GitHub', async () => {
        const market = await service.addMarketplace('acme/market');
        const url = (name: string) => pluginSourceUrl(market.catalog.find(e => e.name === name)!.source, market);
        expect(url('inside')).toBe(`https://github.com/acme/market/tree/${sha(1)}/plugins/inside`);
        expect(url('own-repo')).toBe('https://github.com/acme/own-repo');
        expect(url('mono')).toBe('https://github.com/acme/mono/tree/HEAD/tools/mono');
        expect(url('gitlab')).toBeUndefined();
        const inside = await service.install('inside@team');
        expect(pluginSourceUrl(inside.source, market)).toBe(`https://github.com/acme/market/tree/${sha(1)}/plugins/inside`);
        expect(pluginSourceUrl({ kind: 'local', path: '/x' })).toBeUndefined();
    });

    it('installs directly from GitHub and from a local folder (loaded in place)', async () => {
        const direct = await service.install('acme/mono:tools/mono');
        expect(direct).toMatchObject({ id: 'mono@direct', source: { kind: 'github', path: 'tools/mono', sha: sha(20) } });

        const local = path.join(dataDir, 'my-plugin');
        fs.mkdirSync(path.join(local, 'skills', 's'), { recursive: true });
        fs.writeFileSync(path.join(local, 'skills', 's', 'SKILL.md'), 'x');
        const installed = await service.install(local);
        expect(installed).toMatchObject({ id: 'my-plugin@direct', dir: local, source: { kind: 'local', path: local } });
        await service.remove(installed.id);
        expect(fs.existsSync(local)).toBe(true); // never deletes the user's folder
    });

    it('resolves enablement: on by default, chat beats project beats global', async () => {
        await service.install('acme/mono:tools/mono');
        const id = 'mono@direct';
        expect((await service.enabledFor('claude')).map(p => p.id)).toEqual([id]);
        await service.setEnabled(id, 'global', false);
        expect(await service.enabledFor('copilot')).toEqual([]);
        await service.setEnabled(id, 'project', true, 'proj');
        expect((await service.enabledFor('claude', { projectId: 'proj' })).length).toBe(1);
        await service.setEnabled(id, 'chat', false, 'chat-1');
        expect(await service.enabledFor('claude', { projectId: 'proj', chatId: 'chat-1' })).toEqual([]);
        await service.setEnabled(id, 'chat', null, 'chat-1');
        expect(await service.enablement()).toEqual({ global: { [id]: false }, projects: { proj: { [id]: true } }, chats: {} });
        await expect(service.setEnabled(id, 'project', true)).rejects.toThrow(/project id is required/);
    });

    it('leaves updates pending by default, applies them with auto-update or by hand', async () => {
        await service.addMarketplace('acme/market');
        await service.install('own-repo@team');
        repos['acme/own-repo'].refs.main = sha(11);
        repos['acme/own-repo'].commits[sha(11)] = claudePlugin('own-repo', { 'skills/new/SKILL.md': 'n' });

        const [pending] = await service.checkUpdates();
        expect(pending).toMatchObject({ id: 'own-repo@team', from: { sha: sha(10) }, to: { sha: sha(11) }, applied: false });
        expect((await service.list())[0].update).toEqual({ sha: sha(11) });

        await service.setAutoUpdate(true);
        const [applied] = await service.checkUpdates();
        expect(applied.applied).toBe(true);
        const plugin = (await service.list())[0];
        expect(plugin).toMatchObject({ source: { sha: sha(11) }, manifest: { components: { skills: ['new', 'own-repo-skill'] } } });
        expect(plugin.update).toBeUndefined();
        expect(await service.checkUpdates()).toEqual([]);
    });

    it('never auto-applies an update that adds hooks or MCP servers', async () => {
        await service.addMarketplace('acme/market');
        await service.install('own-repo@team');
        await service.setAutoUpdate(true);
        repos['acme/own-repo'].refs.main = sha(12);
        repos['acme/own-repo'].commits[sha(12)] = claudePlugin('own-repo', { 'hooks/hooks.json': '{"hooks":{}}' });

        const [result] = await service.checkUpdates();
        expect(result).toMatchObject({ applied: false, to: { sha: sha(12), needsConfirm: true } });
        expect((await service.list())[0].source).toMatchObject({ sha: sha(10) });

        expect(await service.update('own-repo@team')).toMatchObject({ applied: true });
        expect((await service.list())[0].manifest.components.hooks).toBe(true);
    });

    it('per-marketplace auto-update overrides the global setting', async () => {
        await service.addMarketplace('acme/market');
        await service.install('own-repo@team');
        await service.setMarketplaceAutoUpdate('team', true);
        repos['acme/own-repo'].refs.main = sha(13);
        repos['acme/own-repo'].commits[sha(13)] = claudePlugin('own-repo');
        expect((await service.checkUpdates())[0].applied).toBe(true);
    });

    it('does not update a versioned plugin whose version did not change', async () => {
        repos['acme/own-repo'].commits[sha(10)] = claudePlugin('own-repo', {}, '1.0.0');
        await service.addMarketplace('acme/market');
        await service.install('own-repo@team');
        repos['acme/own-repo'].refs.main = sha(14);
        repos['acme/own-repo'].commits[sha(14)] = claudePlugin('own-repo', { 'README.md': 'docs only' }, '1.0.0');
        expect(await service.checkUpdates({ apply: true })).toEqual([]);
    });

    it('removes plugins, their cache and overrides; keeps data unless asked', async () => {
        await service.addMarketplace('acme/market');
        const p = await service.install('inside@team');
        await service.setEnabled(p.id, 'chat', false, 'c1');
        fs.mkdirSync(service.dataDirFor(p.id), { recursive: true });

        await expect(service.removeMarketplace('team')).rejects.toThrow(/still installed/);
        await service.remove(p.id);
        expect(fs.existsSync(path.join(dataDir, 'plugins', 'cache', 'team', 'inside'))).toBe(false);
        expect(await service.enablement()).toEqual({ global: {}, projects: {}, chats: {} });
        expect(fs.existsSync(service.dataDirFor(p.id))).toBe(true);

        const again = await service.install('inside@team');
        await service.removeMarketplace('team', { force: true });
        expect(await service.list()).toEqual([]);
        expect(await service.listMarketplaces()).toEqual([]);
        expect(fs.existsSync(path.join(dataDir, 'plugins', 'marketplaces', 'team'))).toBe(false);
        await service.remove(again.id).catch(() => undefined);
        await expect(service.remove('ghost@team', { deleteData: true })).rejects.toThrow(/not found/);
    });

    it('reads a local marketplace and loads its plugins in place', async () => {
        const root = path.join(dataDir, 'local-market');
        fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
        fs.writeFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), marketplaceJson([{ name: 'live', source: './live' }]));
        fs.mkdirSync(path.join(root, 'live', 'commands'), { recursive: true });
        fs.writeFileSync(path.join(root, 'live', 'commands', 'hello.md'), 'hi');

        await service.addMarketplace(root);
        const p = await service.install('live@team');
        expect(p).toMatchObject({ dir: path.join(root, 'live'), source: { kind: 'local' }, manifest: { components: { commands: ['hello'] } } });
        expect(await service.checkUpdates()).toEqual([]);
    });
});
