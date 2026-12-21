import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EFFECTIVE_SKILLS_MARKER, findEffectiveSkillsFolder, withoutShadowedPluginSkills } from '../../src/agents/effective-skills';

describe('effective skills folder', () => {
    let tmp: string;
    beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'eff-skills-')); });
    afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

    it('finds the staged folder by its marker', () => {
        const root = path.join(tmp, 'staged');
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, EFFECTIVE_SKILLS_MARKER), JSON.stringify({ claudePlugin: '/p', shadowedPluginSkills: ['/a', 3] }));
        expect(findEffectiveSkillsFolder([path.join(tmp, 'other'), root])).toEqual({ root, claudePlugin: '/p', shadowedPluginSkills: ['/a'] });
        expect(findEffectiveSkillsFolder([path.join(tmp, 'other')])).toBeUndefined();
        expect(findEffectiveSkillsFolder(undefined)).toBeUndefined();
    });

    it('mirrors a plugin without its shadowed skills', () => {
        const plugin = path.join(tmp, 'plug');
        for (const name of ['keep', 'lost']) {
            fs.mkdirSync(path.join(plugin, 'skills', name), { recursive: true });
            fs.writeFileSync(path.join(plugin, 'skills', name, 'SKILL.md'), name);
        }
        const other = path.join(tmp, 'plug2');
        fs.mkdirSync(path.join(other, 'skills', 'x'), { recursive: true });
        const result = withoutShadowedPluginSkills([plugin, other], {
            root: path.join(tmp, 'staged'),
            claudePlugin: path.join(tmp, 'staged-claude-plugin'),
            shadowedPluginSkills: [path.join(plugin, 'skills', 'lost')],
        });
        expect(result[1]).toBe(other);
        expect(result[0]).not.toBe(plugin);
        expect(fs.readdirSync(path.join(result[0], 'skills'))).toEqual(['keep']);

        // A second turn reuses the mirror; the first one's files are never removed or rewritten.
        const marker = path.join(result[0], 'skills', 'keep', 'SKILL.md');
        const before = fs.statSync(marker).mtimeMs;
        const again = withoutShadowedPluginSkills([plugin, other], {
            root: path.join(tmp, 'staged'),
            claudePlugin: path.join(tmp, 'staged-claude-plugin'),
            shadowedPluginSkills: [path.join(plugin, 'skills', 'lost')],
        });
        expect(again[0]).toBe(result[0]);
        expect(fs.statSync(marker).mtimeMs).toBe(before);
        expect(fs.readdirSync(path.dirname(result[0])).filter(n => n.includes('.tmp-'))).toEqual([]);
    });

    it('throws instead of returning the original plugin when the copy fails', () => {
        const plugin = path.join(tmp, 'plug');
        fs.mkdirSync(path.join(plugin, 'skills', 'lost'), { recursive: true });
        // A file where the mirror folder must go makes the copy fail.
        const claudePlugin = path.join(tmp, 'staged-claude-plugin');
        fs.writeFileSync(`${claudePlugin}-mirrors`, 'blocker');
        expect(() => withoutShadowedPluginSkills([plugin], {
            root: path.join(tmp, 'staged'),
            claudePlugin,
            shadowedPluginSkills: [path.join(plugin, 'skills', 'lost')],
        })).toThrow(/refusing to load it unfiltered/);
    });

    it('throws when the plugin skills folder cannot be read', () => {
        const plugin = path.join(tmp, 'plug');
        fs.mkdirSync(plugin);
        fs.writeFileSync(path.join(plugin, 'skills'), 'not a directory');
        const folder = { root: path.join(tmp, 'staged'), claudePlugin: path.join(tmp, 'c'), shadowedPluginSkills: [path.join(plugin, 'skills', 'x')] };
        expect(() => withoutShadowedPluginSkills([plugin], folder)).toThrow(/refusing to load it unfiltered/);
        expect(withoutShadowedPluginSkills([path.join(tmp, 'none')], folder)).toEqual([path.join(tmp, 'none')]);
    });

    it('builds a new mirror when the plugin changes in place', () => {
        const plugin = path.join(tmp, 'plug');
        fs.mkdirSync(path.join(plugin, 'skills', 'keep'), { recursive: true });
        fs.mkdirSync(path.join(plugin, 'skills', 'lost'), { recursive: true });
        const folder = { root: path.join(tmp, 'staged'), claudePlugin: path.join(tmp, 'c'), shadowedPluginSkills: [path.join(plugin, 'skills', 'lost')] };
        const [first] = withoutShadowedPluginSkills([plugin], folder);
        fs.mkdirSync(path.join(plugin, 'agents'));
        fs.writeFileSync(path.join(plugin, 'agents', 'a.md'), 'new');
        const [second] = withoutShadowedPluginSkills([plugin], folder);
        expect(second).not.toBe(first);
        expect(fs.existsSync(path.join(second, 'agents', 'a.md'))).toBe(true);
        expect(fs.existsSync(first)).toBe(true);
    });

    it('builds a new mirror when an older file changes and the newest mtime and file count stay the same', () => {
        const plugin = path.join(tmp, 'plug');
        fs.mkdirSync(path.join(plugin, 'skills', 'keep'), { recursive: true });
        fs.mkdirSync(path.join(plugin, 'skills', 'lost'), { recursive: true });
        const older = path.join(plugin, 'skills', 'keep', 'SKILL.md');
        const newest = path.join(plugin, 'skills', 'lost', 'SKILL.md');
        fs.writeFileSync(older, 'one');
        fs.writeFileSync(newest, 'x');
        const past = new Date(2020, 0, 1);
        const latest = new Date(2021, 0, 1);
        fs.utimesSync(older, past, past);
        fs.utimesSync(newest, latest, latest);
        const folder = { root: path.join(tmp, 'staged'), claudePlugin: path.join(tmp, 'c'), shadowedPluginSkills: [path.join(plugin, 'skills', 'lost')] };
        const [first] = withoutShadowedPluginSkills([plugin], folder);

        fs.writeFileSync(older, 'two');
        fs.utimesSync(older, past, past);
        fs.utimesSync(plugin, latest, latest);
        const [second] = withoutShadowedPluginSkills([plugin], folder);

        expect(second).not.toBe(first);
        expect(fs.readFileSync(path.join(first, 'skills', 'keep', 'SKILL.md'), 'utf8')).toBe('one');
        expect(fs.readFileSync(path.join(second, 'skills', 'keep', 'SKILL.md'), 'utf8')).toBe('two');
    });
});
