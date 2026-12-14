import { vi } from 'vitest';

// Skill usage is recorded through SettingService (api/skillUsage). Component
// tests fake it as `client.preferences.recordSkillUsage` /
// `recordCommitSkillUsage` on the client they hand in; route
// `recordSkillUsage` to those fakes, else do nothing (it is best-effort and
// would otherwise add a settings write to every test that runs a skill).
// Tests of api/skillUsage itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/skillUsage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/skillUsage')>();
    type Fn = (workspaceId: string, skillName: string) => Promise<unknown>;
    return {
        ...actual,
        recordSkillUsage: (async (client: { preferences?: { recordSkillUsage?: Fn; recordCommitSkillUsage?: Fn } }, workspaceId: string, skillName: string, kind = 'chat') => {
            const fake = kind === 'commit' ? client.preferences?.recordCommitSkillUsage : client.preferences?.recordSkillUsage;
            if (typeof fake === 'function') {await fake(workspaceId, skillName);}
        }) as typeof actual.recordSkillUsage,
    };
});
