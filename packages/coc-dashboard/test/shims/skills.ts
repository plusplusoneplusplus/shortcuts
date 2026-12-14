import { vi } from 'vitest';

// Skills go over ExtensionService (api/skills). Component tests fake them
// either as `client.skills.<op>` on the client they hand in, or as fetches to
// the old `/api/skills` routes; route `skillsApi(client)` to the first, else
// to a test-only REST client (test/helpers/rest-skills-client.ts). Tests of
// api/skills itself call `vi.unmock` on this module.
vi.mock('../../src/react/api/skills', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/react/api/skills')>();
    const { restSkillsFor } = await import('../helpers/rest-skills-client');
    return {
        ...actual,
        skillsApi: ((client: { skills?: unknown; options: never }) => client.skills ?? restSkillsFor(client)) as unknown as typeof actual.skillsApi,
    };
});
