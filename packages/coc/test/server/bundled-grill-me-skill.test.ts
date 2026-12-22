/**
 * Tests for the bundled grill-me skill registration.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { getBundledSkillsPath } from '@plusplusoneplusplus/forge';
import { parseSkillVersionFromFile } from '@plusplusoneplusplus/coc-native';

describe('bundled grill-me skill', () => {
    const skillPath = path.join(getBundledSkillsPath(), 'grill-me', 'SKILL.md');

    it('has a parseable semver version in its frontmatter', () => {
        const version = parseSkillVersionFromFile(path.join(getBundledSkillsPath(), 'grill-me', 'SKILL.md'));
        expect(version).toBeDefined();
        expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    });

    it('keeps the decision tags recognized by Ralph title extraction', () => {
        const content = fs.readFileSync(skillPath, 'utf-8');
        expect(content).toContain('[decision]');
        expect(content).toContain('[assumption]');
        expect(content).toContain('[open]');
    });

    it('keeps the goal heading consumed by Ralph promotion', () => {
        const content = fs.readFileSync(skillPath, 'utf-8');
        expect(content).toContain('## Goal');
    });
});
