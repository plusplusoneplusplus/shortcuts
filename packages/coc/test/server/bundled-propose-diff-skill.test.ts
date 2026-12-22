import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import { autoInstallDefaultSkills, getBundledSkillsRegistry, parseSkillVersionFromFile } from '@plusplusoneplusplus/coc-native';
import { DEFAULT_BUNDLED_SKILLS, DEFAULT_CONFIG } from '../../src/config';
import { getDefaultSkillsToInstall } from '../../src/server/skills/default-skill-selection';

describe('bundled propose-diff skill', () => {
    const skillPath = path.join(getBundledSkillsPath(), 'propose-diff', 'SKILL.md');

    it('registers a bundled skill with matching metadata and a version', () => {
        const entry = getBundledSkillsRegistry().find(skill => skill.name === 'propose-diff');
        expect(entry?.relativePath).toBe('propose-diff');
        const content = fs.readFileSync(skillPath, 'utf-8');
        expect(content).toMatch(/^---\r?\nname: propose-diff\r?\n/);
        expect(content).toContain(`description: ${entry?.description}`);
        expect(parseSkillVersionFromFile(path.join(getBundledSkillsPath(), 'propose-diff', 'SKILL.md'))).toBe('0.0.1');
    });

    it('installs by default without requiring cron or canvas features', () => {
        expect(DEFAULT_BUNDLED_SKILLS).toContain('propose-diff');
        expect(getDefaultSkillsToInstall(DEFAULT_CONFIG.skills.defaultSkills, {
            cronEnabled: false,
            canvasEnabled: false,
        })).toContain('propose-diff');
    });

    it('copies the bundled skill on startup and preserves an up-to-date installation', async () => {
        const installPath = fs.mkdtempSync(path.join(os.tmpdir(), 'propose-diff-'));
        try {
            const defaults = getDefaultSkillsToInstall(DEFAULT_CONFIG.skills.defaultSkills, {
                cronEnabled: false,
                canvasEnabled: false,
            });
            const result = await autoInstallDefaultSkills(getBundledSkillsPath(), installPath, defaults);
            expect(result.errors).toEqual([]);
            expect(result.installed).toContain('propose-diff');
            const installedPath = path.join(installPath, 'propose-diff', 'SKILL.md');
            expect(fs.readFileSync(installedPath, 'utf-8')).toBe(fs.readFileSync(skillPath, 'utf-8'));
            const repeated = await autoInstallDefaultSkills(getBundledSkillsPath(), installPath, ['propose-diff']);
            expect(repeated).toEqual({ installed: [], skipped: ['propose-diff'], errors: [] });
        } finally {
            fs.rmSync(installPath, { recursive: true, force: true });
        }
    });
});
