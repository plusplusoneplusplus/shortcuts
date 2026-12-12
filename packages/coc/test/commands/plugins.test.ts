import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createProgram } from '../../src/cli';
import {
    executeMarketplaceAdd, executeMarketplaceList, executePluginBrowse, executePluginEnable,
    executePluginInstall, executePluginList, executePluginRemove, executePluginUpdate,
} from '../../src/commands/plugins';
import { PluginService } from '../../src/server/plugins/plugin-service';
import { fakeGitHub, sha } from '../server/plugins/fake-github';

describe('coc plugin commands', () => {
    let dataDir: string;
    let service: PluginService;
    let out: string[];

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-plugin-cli-'));
        const github = fakeGitHub({
            'acme/market': {
                refs: { main: sha(1) },
                commits: { [sha(1)]: {
                    '.claude-plugin/marketplace.json': JSON.stringify({ name: 'team', owner: { name: 'x' }, plugins: [{ name: 'p', source: './p', description: 'Does p' }] }),
                    'p/.claude-plugin/plugin.json': JSON.stringify({ name: 'p', version: '1.0.0' }),
                    'p/.mcp.json': JSON.stringify({ mcpServers: { api: { command: 'node' } } }),
                } },
            },
        });
        service = new PluginService(dataDir, { tokenFor: async () => ({}), fetch: github.fetch });
        out = [];
        vi.spyOn(console, 'log').mockImplementation((...args) => { out.push(args.join(' ')); });
        vi.spyOn(console, 'error').mockImplementation((...args) => { out.push(args.join(' ')); });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('adds, browses, installs, lists, toggles, updates and removes', async () => {
        expect(await executeMarketplaceAdd('acme/market', { service })).toBe(0);
        expect(await executeMarketplaceList({ service })).toBe(0);
        expect(await executePluginBrowse(undefined, { service })).toBe(0);
        expect(await executePluginInstall('p@team', { service })).toBe(0);
        expect(await executePluginEnable('p@team', false, { service })).toBe(0);
        expect(await executePluginList({ service })).toBe(0);
        expect(await executePluginUpdate(undefined, { service })).toBe(0);
        expect(await executePluginRemove('p@team', { service })).toBe(0);
        expect(out).toEqual([
            'Added marketplace team (1 plugins)',
            `team  acme/market  1 plugins  @${sha(1).slice(0, 7)}`,
            'p@team\n    Does p',
            'Installed p@team 1.0.0, on for every chat',
            '  Runs on this machine: MCP servers (api)',
            'Disabled p@team',
            'p@team 1.0.0  disabled  claude, copilot',
            'Everything is up to date.',
            'Removed p@team',
        ]);
    });

    it('returns 1 with the reason on failure', async () => {
        expect(await executePluginInstall('missing@nowhere', { service })).toBe(1);
        expect(out).toEqual(['Error: Marketplace "nowhere" not found']);
    });

    it('registers the plugin command tree', () => {
        const plugin = createProgram().commands.find(c => c.name() === 'plugin')!;
        expect(plugin.commands.map(c => c.name()).sort()).toEqual(['browse', 'disable', 'enable', 'install', 'list', 'marketplace', 'remove', 'update']);
        expect(plugin.commands.find(c => c.name() === 'marketplace')!.commands.map(c => c.name())).toEqual(['add', 'list', 'refresh', 'remove']);
    });
});
