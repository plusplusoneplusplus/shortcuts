/**
 * forge ships the skill folders; coc-native holds their registries. Every
 * registered skill must have its folder and SKILL.md here.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { getBundledSkillsRegistry, parseSkillVersionFromFile } from '@plusplusoneplusplus/coc-native';
import { getBundledSkillsPath, getMyWorkSkillsPath } from '../../src/skills';

describe('bundled skill resources', () => {
    it('points at the packaged resource folders', () => {
        expect(getBundledSkillsPath()).toBe(path.resolve(__dirname, '../../resources/bundled-skills'));
        expect(getMyWorkSkillsPath()).toBe(path.resolve(__dirname, '../../resources/my-work-skills'));
    });

    it('has a versioned SKILL.md for every registered bundled skill', () => {
        const registry = getBundledSkillsRegistry();
        expect(registry.length).toBeGreaterThan(0);
        for (const skill of registry) {
            const skillMd = path.join(getBundledSkillsPath(), skill.relativePath, 'SKILL.md');
            expect(fs.existsSync(skillMd), skillMd).toBe(true);
            expect(parseSkillVersionFromFile(skillMd), skillMd).toMatch(/^\d+(\.\d+){0,2}$/);
        }
    });

    it('has the My Work skill folders', () => {
        expect(fs.existsSync(path.join(getMyWorkSkillsPath(), 'swe-1on1-notes', 'SKILL.md'))).toBe(true);
    });
});
