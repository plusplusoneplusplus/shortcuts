import { describe, it, expect, vi } from 'vitest';
vi.unmock('../../../src/react/api/skillUsage');
const { patchRepoPreferences } = vi.hoisted(() => ({ patchRepoPreferences: vi.fn(async () => ({})) }));
vi.mock('../../../src/react/api/repoPreferences', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../src/react/api/repoPreferences')>()),
    patchRepoPreferences,
}));
import type { CocClient } from '../../../src/react/api/coc-client';
import { recordSkillUsage } from '../../../src/react/api/skillUsage';

describe('recordSkillUsage over SettingService', () => {
    const client = { options: {} } as unknown as CocClient;

    it('merges one chat skill entry into the workspace preferences', async () => {
        await recordSkillUsage(client, 'repo/a', 'impl');
        const [owner, ws, patch] = patchRepoPreferences.mock.calls[0] as unknown as [unknown, string, { skillUsageMap: Record<string, string> }];
        expect(owner).toBe(client);
        expect(ws).toBe('repo/a');
        expect(Object.keys(patch)).toEqual(['skillUsageMap']);
        expect(Number.isNaN(Date.parse(patch.skillUsageMap.impl))).toBe(false);
    });

    it('records commit skills in their own map', async () => {
        await recordSkillUsage(client, 'repo/a', 'go-deep', 'commit');
        const patch = patchRepoPreferences.mock.calls[1]![2] as unknown as Record<string, unknown>;
        expect(Object.keys(patch)).toEqual(['commitSkillUsageMap']);
    });
});
