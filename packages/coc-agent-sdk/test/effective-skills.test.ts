import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { EFFECTIVE_SKILLS_MARKER, findEffectiveSkillsFolder, withoutShadowedPluginSkills } from '../src/effective-skills';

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
});
