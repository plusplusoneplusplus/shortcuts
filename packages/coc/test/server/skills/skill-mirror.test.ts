import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CLAUDE_SKILL_MIRROR, CODEX_SKILL_MIRROR, syncInstalledSkills } from '../../../src/server/skills/skill-mirror';

describe('skill mirror', () => {
    let tempDir: string;
    let skillsDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-mirror-'));
        skillsDir = path.join(tempDir, 'skills');
        vi.stubEnv('CLAUDE_HOME', path.join(tempDir, 'claude'));
        vi.stubEnv('CODEX_HOME', path.join(tempDir, 'codex'));
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function createSkill(name: string, version: string): void {
        fs.mkdirSync(path.join(skillsDir, name, 'references'), { recursive: true });
        fs.writeFileSync(path.join(skillsDir, name, 'SKILL.md'), `---\nmetadata:\n  version: ${version}\n---\n\n# ${name}`);
        fs.writeFileSync(path.join(skillsDir, name, 'references', 'ref.md'), '# Reference');
    }

    it('mirrors into the provider homes, by default in the home folder', () => {
        expect(CLAUDE_SKILL_MIRROR.dir()).toBe(path.join(tempDir, 'claude', 'commands'));
        expect(CODEX_SKILL_MIRROR.dir()).toBe(path.join(tempDir, 'codex', 'skills'));
        vi.stubEnv('CLAUDE_HOME', '');
        vi.stubEnv('CODEX_HOME', '');
        expect(CLAUDE_SKILL_MIRROR.dir()).toBe(path.join(os.homedir(), '.claude', 'commands'));
        expect(CODEX_SKILL_MIRROR.dir()).toBe(path.join(os.homedir(), '.codex', 'skills'));
    });

    it('syncs new skills, then only newer versions', async () => {
        createSkill('alpha', '1.0.0');
        createSkill('beta', '1.0.0');
        createSkill('.system', '1.0.0');
        for (const target of [CLAUDE_SKILL_MIRROR, CODEX_SKILL_MIRROR]) {
            const first = await syncInstalledSkills(target, skillsDir);
            expect({ synced: first.synced.sort(), errors: first.errors }).toEqual({ synced: ['alpha', 'beta'], errors: [] });
        }
        expect(fs.existsSync(path.join(tempDir, 'claude', 'commands', 'alpha.md'))).toBe(true);
        expect(fs.existsSync(path.join(tempDir, 'codex', 'skills', 'alpha', 'references', 'ref.md'))).toBe(true);

        createSkill('alpha', '2.0.0');
        for (const target of [CLAUDE_SKILL_MIRROR, CODEX_SKILL_MIRROR]) {
            expect(await syncInstalledSkills(target, skillsDir)).toEqual({ synced: ['alpha'], errors: [] });
        }
        expect(fs.readFileSync(path.join(tempDir, 'claude', 'commands', 'alpha.md'), 'utf-8')).toContain('2.0.0');
    });

    it('reports a skill that fails, and nothing when there is no skills folder', async () => {
        expect(await syncInstalledSkills(CODEX_SKILL_MIRROR, skillsDir)).toEqual({ synced: [], errors: [] });
        fs.mkdirSync(path.join(skillsDir, 'broken'), { recursive: true });
        expect(await syncInstalledSkills(CODEX_SKILL_MIRROR, skillsDir))
            .toEqual({ synced: [], errors: [{ name: 'broken', error: 'Source skill does not exist' }] });
    });
});
