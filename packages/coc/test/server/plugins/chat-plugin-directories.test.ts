import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    chatPluginDirectories,
    chatPluginSkillDirectories,
    isGlobalSkillsPluginEnabled,
    resetPluginServicesForTests,
} from '../../../src/server/plugins';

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
    });

    it('returns an empty list with no plugins installed', async () => {
        const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-chat-plugins-empty-'));
        try {
            expect(await chatPluginDirectories(empty, 'claude', {})).toEqual([]);
        } finally {
            fs.rmSync(empty, { recursive: true, force: true });
        }
    });

    it('returns skill folders for enabled plugins across all providers', async () => {
        const pluginDir = path.join(dataDir, 'plugins', 'cache', 'fmt');
        const skillsDir = path.join(pluginDir, 'skills');
        fs.mkdirSync(skillsDir, { recursive: true });
        fs.writeFileSync(path.join(skillsDir, 'format.md'), '# format');

        const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugins', 'state.json'), 'utf8'));
        state.plugins = [{
            ...plugin('fmt@mkt', pluginDir, ['claude', 'copilot']),
            manifest: {
                name: 'fmt',
                format: 'claude',
                components: { skills: ['format'] },
                providers: ['claude', 'copilot'],
            },
        }];
        fs.writeFileSync(path.join(dataDir, 'plugins', 'state.json'), JSON.stringify(state));
        resetPluginServicesForTests();

        expect(await chatPluginSkillDirectories(dataDir, {})).toEqual([skillsDir]);
    });

    it('uses chat, project and global enablement for the built-in Global plugin', async () => {
        const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'plugins', 'state.json'), 'utf8'));
        state.enablement.global['global@coc'] = false;
        fs.writeFileSync(path.join(dataDir, 'plugins', 'state.json'), JSON.stringify(state));
        resetPluginServicesForTests();

        expect(await isGlobalSkillsPluginEnabled(dataDir, {})).toBe(false);
        expect(await isGlobalSkillsPluginEnabled(dataDir, { projectId: 'ws1' })).toBe(false);
    });
});

describe('registerPluginUpdateJob', () => {
    it('registers a recurring, flag-gated update check', async () => {
        const { registerPluginUpdateJob, PLUGIN_UPDATE_JOB_ID, PLUGIN_UPDATE_INTERVAL_MS } = await import('../../../src/server/plugins');
        const specs: Array<{ id: string; when: { every: number }; enabled?: () => boolean }> = [];
        let on = true;
        registerPluginUpdateJob({ register: spec => { specs.push(spec); } }, os.tmpdir(), () => on);
        expect(specs).toHaveLength(1);
        expect(specs[0].id).toBe(PLUGIN_UPDATE_JOB_ID);
        expect(specs[0].when).toEqual({ every: PLUGIN_UPDATE_INTERVAL_MS });
        expect(specs[0].enabled?.()).toBe(true);
        on = false;
        expect(specs[0].enabled?.()).toBe(false);
    });

    it('runs checkUpdates on the data dir store without throwing when nothing is installed', async () => {
        const { registerPluginUpdateJob } = await import('../../../src/server/plugins');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-plugin-job-'));
        try {
            let run: (() => Promise<void>) | undefined;
            registerPluginUpdateJob({ register: spec => { run = spec.run; } }, dir, () => true);
            await expect(run!()).resolves.toBeUndefined();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
