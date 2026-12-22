import { describe, expect, it } from 'vitest';
import { getDefaultSkillsToInstall } from '../../src/server/skills/default-skill-selection';

describe('getDefaultSkillsToInstall', () => {
    const defaults = ['delegate', 'cron', 'canvas', 'rethink'];

    it('keeps the cron skill only when schedules are on', () => {
        expect(getDefaultSkillsToInstall(defaults, { cronEnabled: true })).toEqual(defaults);
        expect(getDefaultSkillsToInstall(defaults, { cronEnabled: false })).toEqual(['delegate', 'canvas', 'rethink']);
    });
});
