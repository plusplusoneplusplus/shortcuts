import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readMarketplace, readPluginManifest } from '@plusplusoneplusplus/coc-native';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-manifest-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function write(files: Record<string, unknown>): void {
    for (const [rel, value] of Object.entries(files)) {
        const p = path.join(dir, ...rel.split('/'));
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, typeof value === 'string' ? value : JSON.stringify(value));
    }
}

describe('readPluginManifest', () => {
    it('reads a Claude plugin and lists its components', async () => {
        write({
            '.claude-plugin/plugin.json': { name: 'deploy-tools', version: '1.2.0', description: 'Deploys', mcpServers: { inline: { command: 'node' } } },
            'skills/deploy/SKILL.md': '---\nname: deploy\n---',
            'skills/not-a-skill/README.md': 'x',
            'agents/reviewer.md': 'a',
            'commands/status.md': 'c',
            'hooks/hooks.json': { hooks: {} },
            '.mcp.json': { mcpServers: { api: { command: 'node' } } },
            'bin/tool': '#!/bin/sh',
        });
        const m = await readPluginManifest(dir);
        expect(m).toMatchObject({ name: 'deploy-tools', version: '1.2.0', description: 'Deploys', format: 'claude', providers: ['claude', 'copilot'] });
        expect(m.components).toEqual({
            skills: ['deploy'], agents: ['reviewer'], commands: ['status'], mcpServers: ['api', 'inline'], hooks: true, lspServers: false, bin: true,
        });
    });

    it('detects Agent Plugins 1.0 and Copilot legacy manifests', async () => {
        write({ 'plugin.json': { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'portable' }, 'mcp.json': { mcpServers: { docs: {} } } });
        expect(await readPluginManifest(dir)).toMatchObject({ name: 'portable', format: 'agent-plugins', components: { mcpServers: ['docs'] } });
        write({ 'plugin.json': { name: 'legacy' }, 'agents/helper.agent.md': 'x' });
        expect(await readPluginManifest(dir)).toMatchObject({ name: 'legacy', format: 'copilot', components: { agents: ['helper'] } });
    });
});

describe('readMarketplace', () => {
    it('finds .claude-plugin/marketplace.json and normalizes every source form', async () => {
        write({
            '.claude-plugin/marketplace.json': {
                name: 'team-tools', owner: { name: 'Team' }, metadata: { description: 'Ours' },
                plugins: [
                    { name: 'local-one', source: './plugins/local-one', version: '1.0.0' },
                    { name: 'gh', source: { source: 'github', repo: 'acme/gh-plugin', ref: 'v2' } },
                    { name: 'sub', source: { source: 'git-subdir', url: 'https://github.com/acme/mono.git', path: 'tools/sub', sha: 'a'.repeat(40) } },
                    { name: 'gitlab', source: { source: 'url', url: 'https://gitlab.com/acme/x.git' } },
                    { name: 'npm-one', source: { source: 'npm', package: '@acme/x' } },
                    { name: 'escape', source: '../outside' },
                    { name: 'bad name!', source: './x' },
                ],
            },
        });
        const catalog = await readMarketplace(dir);
        expect(catalog).toMatchObject({ name: 'team-tools', description: 'Ours' });
        expect(catalog.plugins.map(p => [p.name, p.source])).toEqual([
            ['local-one', { kind: 'path', path: 'plugins/local-one' }],
            ['gh', { kind: 'github', owner: 'acme', repo: 'gh-plugin', ref: 'v2' }],
            ['sub', { kind: 'github', owner: 'acme', repo: 'mono', sha: 'a'.repeat(40), path: 'tools/sub' }],
            ['gitlab', { kind: 'unsupported', type: 'url' }],
            ['npm-one', { kind: 'unsupported', type: 'npm' }],
            ['escape', { kind: 'unsupported', type: 'path-outside-marketplace' }],
        ]);
    });

    it('reads the display name, author and homepage, keeping only https links', async () => {
        write({ 'marketplace.json': { name: 'm', plugins: [
            { name: 'a', source: './a', displayName: 'Plugin A', author: { name: 'Acme', email: 'x@example.com' }, homepage: 'https://acme.test/a' },
            { name: 'b', source: './b', author: 'Solo', homepage: 'javascript:alert(1)', repository: 'https://github.com/solo/b' },
            { name: 'c', source: './c', homepage: 'http://plain.test' },
        ] } });
        const [a, b, c] = (await readMarketplace(dir)).plugins;
        expect(a).toMatchObject({ displayName: 'Plugin A', author: 'Acme', homepage: 'https://acme.test/a' });
        expect(b).toMatchObject({ author: 'Solo', homepage: 'https://github.com/solo/b' });
        expect(c).not.toHaveProperty('homepage');
        write({ '.claude-plugin/plugin.json': { name: 'p', author: { name: 'Acme' } } });
        expect(await readPluginManifest(dir)).toMatchObject({ author: 'Acme' });
    });
});
