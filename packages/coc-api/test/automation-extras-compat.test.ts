import { describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import {
    AutomationSchema, AutomationSource, RepoEventSourceSchema, automationTimestamp, createScheduleFacade, encodeAutomationId,
    type Automation, type AutomationCalls,
} from '../src';

const ID = encodeAutomationId('ws-1', 'sch-1');

function fakeCalls(answer: Partial<{ apiToken: string; source: AutomationSource }> = {}) {
    const current = create(AutomationSchema, { id: ID, name: 'Nightly', repoId: 'ws-1' });
    const calls = {
        getAutomation: vi.fn(async (req: { id: string; includeEvents?: boolean }) => ({
            automation: current,
            ...(req.includeEvents ? {
                eventSource: create(RepoEventSourceSchema, { state: 'ok', repo: 'acme/app', lastPolledAt: automationTimestamp('2026-12-14T10:00:00.000Z') }),
                skippedEvents: [{ $typeName: 'coc.v1.RepoEventSkip' as const, at: automationTimestamp('2026-12-14T09:00:00.000Z'), event: 'pull_request', action: 'opened', summary: '#12', url: 'u', reason: 'filtered' }],
            } : {}),
        })),
        updateAutomation: vi.fn(async (req: { automation: Automation; updateMask: { paths: string[] } }) => ({
            automation: create(AutomationSchema, { ...current, id: encodeAutomationId('ws-1', 'sch-2'), source: answer.source ?? AutomationSource.USER }),
            apiToken: answer.apiToken ?? '',
        })),
        createAutomation: vi.fn(async (req: { automation: Automation }) => ({
            automation: create(AutomationSchema, { ...req.automation, action: { ...req.automation.action, prompt: 'Clear prompt' } }),
            rawPrompt: '```\nClear prompt\n```',
        })),
    };
    return calls as unknown as AutomationCalls & typeof calls;
}

describe('schedule facade extras', () => {
    it('moves with the source path and answers the re-keyed schedule', async () => {
        const calls = fakeCalls({ source: AutomationSource.REPO });
        const { schedule } = await createScheduleFacade(calls).move('ws-1', 'sch-1', 'repo');
        const req = calls.updateAutomation.mock.calls[0][0];
        expect(req.updateMask.paths).toEqual(['source']);
        expect(req.automation.source).toBe(AutomationSource.REPO);
        expect(schedule).toMatchObject({ id: 'sch-2', source: 'repo' });
    });

    it('turns the API trigger on with a token and off again', async () => {
        const calls = fakeCalls({ apiToken: 'coc_at_x' });
        const facade = createScheduleFacade(calls);
        expect(await facade.createApiToken('ws-1', 'sch-1')).toMatchObject({ token: 'coc_at_x', schedule: { name: 'Nightly' } });
        expect(calls.updateAutomation.mock.calls[0][0].automation.triggers.map(t => t.kind.case)).toEqual(['api']);
        await facade.deleteApiToken('ws-1', 'sch-1');
        expect(calls.updateAutomation.mock.calls[1][0]).toMatchObject({ updateMask: { paths: ['api_token'] } });
        expect(calls.updateAutomation.mock.calls[1][0].automation.triggers).toEqual([]);
    });

    it('reads repo-event status and refines a prompt in the workspace scope', async () => {
        const calls = fakeCalls();
        const facade = createScheduleFacade(calls);
        expect(await facade.events('ws-1', 'sch-1')).toEqual({
            source: { state: 'ok', repo: 'acme/app', lastPolledAt: '2026-12-14T10:00:00.000Z' },
            skips: [{ at: '2026-12-14T09:00:00.000Z', event: 'pull_request', action: 'opened', summary: '#12', url: 'u', reason: 'filtered' }],
        });
        expect(await facade.refine('group-app', { instructions: 'rough', hint: 'shorter' })).toEqual({ refined: 'Clear prompt', raw: '```\nClear prompt\n```' });
        const [req, options] = calls.createAutomation.mock.calls[0] as unknown as [{ projectId: string; validateOnly: boolean; refinePrompt: boolean; refineHint: string; automation: Automation }, object];
        expect(req).toMatchObject({ projectId: 'group-app', validateOnly: true, refinePrompt: true, refineHint: 'shorter' });
        expect(req.automation.action).toMatchObject({ prompt: 'rough', model: '' });
        expect(options).toEqual({});
    });
});
