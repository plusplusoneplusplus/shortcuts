import { describe, expect, it } from 'vitest';
import * as path from 'path';
import { resolveEffectiveSkills, type EffectiveSkillCandidate } from '../../../src/server/executors/effective-skills-resolver';

describe('resolveEffectiveSkills', () => {
    it('applies project > plugin > global precedence and identifies the shadowing source', () => {
        const project: EffectiveSkillCandidate = {
            name: 'review',
            skillFilePath: path.join('project', 'skills', 'review', 'SKILL.md'),
            layer: 'project',
            source: 'project repo',
        };
        const plugin: EffectiveSkillCandidate = {
            name: 'review',
            skillFilePath: path.join('plugins', 'reviewer', 'skills', 'review', 'SKILL.md'),
            layer: 'plugin',
            source: 'reviewer@marketplace',
        };
        const global: EffectiveSkillCandidate = {
            name: 'review',
            skillFilePath: path.join('global', 'skills', 'review', 'SKILL.md'),
            layer: 'global',
            source: 'Global',
        };

        const result = resolveEffectiveSkills([global, plugin, project]);

        expect(result.effective).toEqual([project]);
        expect(result.shadowed).toEqual([
            { ...plugin, shadowedBy: project },
            { ...global, shadowedBy: project },
        ]);
    });

    it('keeps caller order within a layer and leaves unique skills effective', () => {
        const firstPlugin: EffectiveSkillCandidate = {
            name: 'lint',
            skillFilePath: path.join('plugins', 'first', 'skills', 'lint', 'SKILL.md'),
            layer: 'plugin',
            source: 'first@marketplace',
        };
        const secondPlugin: EffectiveSkillCandidate = {
            name: 'lint',
            skillFilePath: path.join('plugins', 'second', 'skills', 'lint', 'SKILL.md'),
            layer: 'plugin',
            source: 'second@marketplace',
        };
        const otherGlobal: EffectiveSkillCandidate = {
            name: 'format',
            skillFilePath: path.join('global', 'skills', 'format', 'SKILL.md'),
            layer: 'global',
            source: 'Global',
        };

        const result = resolveEffectiveSkills([otherGlobal, firstPlugin, secondPlugin]);

        expect(result.effective).toEqual([firstPlugin, otherGlobal]);
        expect(result.shadowed).toEqual([{ ...secondPlugin, shadowedBy: firstPlugin }]);
    });

    it('returns empty results when there are no candidates', () => {
        expect(resolveEffectiveSkills([])).toEqual({ effective: [], shadowed: [] });
    });
});
