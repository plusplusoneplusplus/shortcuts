/** readInstalledSkills: the skill folder reader, which doesn't block. */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { readInstalledSkills } from '../../src/server/skills/skill-handler';

function writeSkill(root: string, name: string, content: string, extras: { references?: string[]; scripts?: string[] } = {}): void {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
    for (const [sub, files] of Object.entries(extras)) {
        fs.mkdirSync(path.join(dir, sub), { recursive: true });
        for (const file of files ?? []) fs.writeFileSync(path.join(dir, sub, file), 'x');
    }
}

describe('readInstalledSkills', () => {
    let tmpDir: string;

    beforeEach(() => { tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-async-')); });
    afterEach(() => { fs.rmSync(tmpDir, { recursive: true, force: true }); });

    it('reads each skill folder with its frontmatter and file lists', async () => {
        writeSkill(tmpDir, 'alpha', '---\nname: alpha\ndescription: Alpha skill\nversion: 1.2.0\nvariables: [a, b]\n---\nBody text', {
            references: ['z.md', 'a.md'],
            scripts: ['run.sh'],
        });
        writeSkill(tmpDir, 'beta', '# Beta\nBeta description');
        // Not skills: a folder without SKILL.md and a loose file.
        fs.mkdirSync(path.join(tmpDir, 'not-a-skill'));
        fs.writeFileSync(path.join(tmpDir, 'README.md'), 'hi');
        // A subfolder inside references is not a file.
        fs.mkdirSync(path.join(tmpDir, 'beta', 'references', 'nested'), { recursive: true });

        const asyncSkills = await readInstalledSkills(tmpDir);
        expect(asyncSkills.map(s => s.name).sort()).toEqual(['alpha', 'beta']);
        const alpha = asyncSkills.find(s => s.name === 'alpha')!;
        expect(alpha).toMatchObject({ description: 'Alpha skill', version: '1.2.0', variables: ['a', 'b'], references: ['a.md', 'z.md'], scripts: ['run.sh'] });
        expect(asyncSkills.find(s => s.name === 'beta')!.references).toEqual([]);
    });

    it('returns an empty list for a missing folder', async () => {
        expect(await readInstalledSkills(path.join(tmpDir, 'missing'))).toEqual([]);
    });
});
