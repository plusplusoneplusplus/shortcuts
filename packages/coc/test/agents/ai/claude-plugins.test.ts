import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildClaudePluginQueryOptions, claudeConfigDir, claudeNativePluginIds } from '../../../src/agents/claude-plugins';

describe('claude-plugins', () => {
    let root: string;
    let configDir: string;
    let cwd: string;

    const write = (file: string, value: unknown) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claude-plugins-'));
        configDir = path.join(root, 'config');
        cwd = path.join(root, 'repo');
        fs.mkdirSync(cwd, { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    it('finds nothing when Claude Code has no config', () => {
        expect(claudeNativePluginIds(cwd, configDir)).toEqual([]);
    });

    it('collects installed plugins and enabledPlugins from user, project and local settings', () => {
        write(path.join(configDir, 'plugins', 'installed_plugins.json'), {
            version: 2,
            plugins: { 'fmt@tools': [{ scope: 'user' }], 'lint@tools': [] },
        });
        write(path.join(configDir, 'settings.json'), { enabledPlugins: { 'fmt@tools': true, 'old@mkt': false } });
        write(path.join(cwd, '.claude', 'settings.json'), { enabledPlugins: { 'team@corp': true } });
        write(path.join(cwd, '.claude', 'settings.local.json'), { enabledPlugins: { 'mine@me': true } });

        expect(claudeNativePluginIds(cwd, configDir)).toEqual(['fmt@tools', 'lint@tools', 'mine@me', 'old@mkt', 'team@corp']);
    });

    it('skips unreadable or malformed files', () => {
        write(path.join(configDir, 'settings.json'), '{not json');
        write(path.join(configDir, 'plugins', 'installed_plugins.json'), { plugins: ['not', 'an', 'object'] });
        write(path.join(cwd, '.claude', 'settings.json'), { enabledPlugins: 'x' });

        expect(claudeNativePluginIds(cwd, configDir)).toEqual([]);
    });

    it('reads only user files without a working directory', () => {
        write(path.join(configDir, 'settings.json'), { enabledPlugins: { 'a@b': true } });
        write(path.join(cwd, '.claude', 'settings.json'), { enabledPlugins: { 'c@d': true } });

        expect(claudeNativePluginIds(undefined, configDir)).toEqual(['a@b']);
    });

    it('builds query options that load only host plugins and turn native ones off', () => {
        write(path.join(configDir, 'settings.json'), { enabledPlugins: { 'fmt@tools': true } });

        expect(buildClaudePluginQueryOptions(['/p/one'], cwd, configDir)).toEqual({
            plugins: [{ type: 'local', path: '/p/one' }],
            settings: { enabledPlugins: { 'fmt@tools': false }, syncClaudeAiPlugins: false },
        });
    });

    it('still turns synced plugins off with an empty plugin list', () => {
        expect(buildClaudePluginQueryOptions([], cwd, configDir)).toEqual({
            plugins: [],
            settings: { syncClaudeAiPlugins: false },
        });
    });

    it('honors CLAUDE_CONFIG_DIR', () => {
        expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: configDir })).toBe(configDir);
        expect(claudeConfigDir({})).toBe(path.join(os.homedir(), '.claude'));
    });
});
