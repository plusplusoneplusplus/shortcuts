import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { chatPluginDirectories, resetPluginServicesForTests } from '../../../src/server/plugins';

function plugin(id: string, dir: string, providers: string[]) {
    const [name, marketplace] = id.split('@');
    return {
        id, name, marketplace, dir,
        source: { kind: 'github', owner: 'o', repo: 'r', sha: 'a'.repeat(40) },
        installedAt: '2026-12-12T00:00:00Z',
        updatedAt: '2026-12-12T00:00:00Z',
        manifest: { name, format: 'claude', components: {}, providers },
    };
}

describe('chatPluginDirectories', () => {
    let dataDir: string;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-plugins-'));
        resetPluginServicesForTests();
        const state = {
            version: 1,
            marketplaces: [],
            plugins: [
                plugin('fmt@mkt', '/cache/fmt', ['claude', 'copilot']),
                plugin('review@mkt', '/cache/review', ['claude', 'copilot']),
                plugin('codex-only@mkt', '/cache/codex', []),
            ],
            enablement: {
                global: { 'review@mkt': false },
                projects: { ws1: { 'review@mkt': true } },
                chats: { chat9: { 'fmt@mkt': false } },
            },
            settings: { autoUpdate: false },
        };
        fs.mkdirSync(path.join(dataDir, 'plugins'), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'plugins', 'state.json'), JSON.stringify(state));
    });

    afterEach(() => {
        resetPluginServicesForTests();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });

    it('returns the folders of plugins on for the provider, project and chat', async () => {
        expect(await chatPluginDirectories(dataDir, 'claude', {})).toEqual(['/cache/fmt']);
        expect(await chatPluginDirectories(dataDir, 'copilot', { projectId: 'ws1' })).toEqual(['/cache/fmt', '/cache/review']);
        expect(await chatPluginDirectories(dataDir, 'claude', { projectId: 'ws1', chatId: 'chat9' })).toEqual(['/cache/review']);
    });

    it('returns undefined for providers outside plugin support', async () => {
        expect(await chatPluginDirectories(dataDir, 'codex', {})).toBeUndefined();
        expect(await chatPluginDirectories(dataDir, 'opencode', {})).toBeUndefined();
    });

    it('returns an empty list with no plugins installed', async () => {
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-plugins-empty-'));
        try {
            expect(await chatPluginDirectories(empty, 'claude', {})).toEqual([]);
        } finally {
            fs.rmSync(empty, { recursive: true, force: true });
        }
    });
});
