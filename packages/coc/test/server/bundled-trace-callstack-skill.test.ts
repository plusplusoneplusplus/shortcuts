/**
 * Tests for the bundled trace-callstack skill registration.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import { getBundledSkillsRegistry, parseSkillVersionFromFile } from '@plusplusoneplusplus/coc-native';
describe('bundled trace-callstack skill', () => {
    const skillPath = path.join(getBundledSkillsPath(), 'trace-callstack', 'SKILL.md');

    it('is registered in the bundled-skills registry', () => {
        const entry = getBundledSkillsRegistry().find(s => s.name === 'trace-callstack');
        expect(entry).toBeDefined();
        expect(entry?.relativePath).toBe('trace-callstack');
    });

    it('has a matching name and a parseable semver version in its frontmatter', () => {
        const content = fs.readFileSync(skillPath, 'utf-8');
        expect(content).toMatch(/^---\r?\nname: trace-callstack\r?\n/);
        expect(parseSkillVersionFromFile(path.join(getBundledSkillsPath(), 'trace-callstack', 'SKILL.md'))).toMatch(/^\d+\.\d+\.\d+$/);
    });
});
