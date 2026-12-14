import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sdkServiceRegistry } from '@plusplusoneplusplus/coc-agent-sdk';
import { availableEffortTier } from '../../src/server/tasks/available-effort-tier';
import { prepareTaskForEnqueue } from '../../src/server/routes/queue-enqueue';
import { ProcessLifecycleRunner } from '../../src/server/executors/process-lifecycle-runner';
import { createMockProcessStore } from './helpers/mock-process-store';
import type { QueuedTask } from '@plusplusoneplusplus/forge';

const listModels = vi.fn();
const model = (id: string, state = 'enabled') => ({ id, policy: { state }, supportedReasoningEfforts: ['medium', 'high'] });
beforeEach(() => {
    vi.spyOn(sdkServiceRegistry, 'getOrThrow').mockReturnValue({ listModels } as any);
    listModels.mockReset().mockResolvedValue([model('gpt-6.1-terra')]);
});

describe('availableEffortTier', () => {
    it('replaces an unavailable configured Auto model with the available provider tier default', async () => {
        expect(await availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra', reasoningEffort: 'high' }))
            .toEqual({ model: 'gpt-6.1-terra', reasoningEffort: 'medium' });
    });
    it('does not accept a model from another provider even if it appears in the catalog', async () => {
        listModels.mockResolvedValue([model('claude-sonnet-4.6'), model('gpt-6.1-terra')]);
        expect((await availableEffortTier('codex', 'low', { model: 'claude-sonnet-4.6' })).model).toBe('gpt-6.1-terra');
    });
    it('does not select an unrelated catalog model when both tier choices are unavailable', async () => {
        listModels.mockResolvedValue([model('gpt-6.2-sol')]);
        await expect(availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra' }))
            .rejects.toThrow(/No compatible Auto model.*Choose an available model or update/);
    });
    it('fails before dispatch when no model advertises support for the selected effort', async () => {
        listModels.mockResolvedValue([{ id: 'gpt-6.1-terra' }]);
        await expect(availableEffortTier('copilot', 'low', { model: 'missing', reasoningEffort: 'high' }))
            .rejects.toThrow(/No compatible Auto model/);
    });
    it('keeps an available configured model and effort', async () => {
        listModels.mockResolvedValue([model('gpt-5.6-terra')]);
        expect(await availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra', reasoningEffort: 'high' }))
            .toEqual({ model: 'gpt-5.6-terra', reasoningEffort: 'high' });
    });
    it('rejects disabled models, even when the id is in the catalog', async () => {
        listModels.mockResolvedValue([model('gpt-5.6-terra', 'disabled'), model('gpt-6.1-terra')]);
        expect((await availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra' })).model).toBe('gpt-6.1-terra');
    });
    it('rejects an effort the catalog says the selected model cannot use', async () => {
        listModels.mockResolvedValue([model('gpt-5.6-terra'), model('gpt-6.1-terra')]);
        expect((await availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra', reasoningEffort: 'xhigh' })).model).toBe('gpt-6.1-terra');
    });
    it('preserves an explicit effort when replacing an automatic model', async () => {
        expect(await availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra' }, 'high'))
            .toEqual({ model: 'gpt-6.1-terra', reasoningEffort: 'high' });
    });
    it.each([{ models: [] }, { models: [model('gpt-6.1-terra', 'disabled')] }])('gives an actionable error when no compatible tier model is available', async ({ models }) => {
        listModels.mockResolvedValue(models);
        await expect(availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra' }))
            .rejects.toThrow(/No compatible Auto model.*Choose an available model or update/);
    });
    it('preserves the configured tier and explicit effort when catalog discovery fails', async () => {
        listModels.mockRejectedValue(new Error('Catalog unavailable'));
        expect(await availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra', reasoningEffort: 'medium' }, 'high'))
            .toEqual({ model: 'gpt-5.6-terra', reasoningEffort: 'high' });
    });
    it('admits a tier-selected chat when discovery temporarily fails', async () => {
        listModels.mockRejectedValue(new Error('CLI not ready'));
        const input: any = { type: 'chat', payload: { kind: 'chat', provider: 'copilot' }, config: { effortTier: 'low' } };
        await prepareTaskForEnqueue(input, { getEffortTiersForProvider: () => ({ low: { model: 'gpt-5.6-terra', reasoningEffort: 'high' } }) });
        expect(input.config.model).toBe('gpt-5.6-terra');
        expect(input.config.reasoningEffort).toBe('high');
    });
    it('validates implicit models for a concrete provider at enqueue', async () => {
        const input: any = { type: 'chat', payload: { kind: 'chat', provider: 'copilot' }, config: { effortTier: 'low' } };
        await prepareTaskForEnqueue(input, { getEffortTiersForProvider: () => ({ low: { model: 'gpt-5.6-terra' } }) });
        expect(input.config.model).toBe('gpt-6.1-terra');
    });
    it.each([{ models: [] }, { models: [model('gpt-6.2-sol')] }])('admits the configured tier with an incomplete catalog: %j', async ({ models }) => {
        listModels.mockResolvedValue(models);
        const input: any = { type: 'chat', payload: { kind: 'chat', provider: 'copilot' }, config: { effortTier: 'low' } };
        await prepareTaskForEnqueue(input, { getEffortTiersForProvider: () => ({ low: { model: 'gpt-5.6-terra', reasoningEffort: 'high' } }) });
        expect(input.config.model).toBe('gpt-5.6-terra');
        expect(input.config.reasoningEffort).toBe('high');
        await expect(availableEffortTier('copilot', 'low', { model: 'gpt-5.6-terra' })).rejects.toThrow(/No compatible Auto model/);
    });
    it('still rejects explicit disabled tier choices at admission', async () => {
        listModels.mockResolvedValue([model('gpt-6.1-terra', 'disabled')]);
        const input: any = { type: 'chat', payload: { kind: 'chat', provider: 'copilot' }, config: { effortTier: 'low' } };
        await expect(prepareTaskForEnqueue(input, {})).rejects.toThrow(/No compatible Auto model/);
    });
    it('leaves explicit models untouched, including unavailable ones', async () => {
        const input: any = { type: 'chat', payload: { kind: 'chat', provider: 'copilot' }, config: { effortTier: 'low', model: 'explicit-model' } };
        await prepareTaskForEnqueue(input, {});
        expect(input.config.model).toBe('explicit-model');
        expect(listModels).not.toHaveBeenCalled();
    });
    it.each([true, false, 'catalog-error'])('validates the tier after Auto selects the execution provider (available: %s)', async available => {
        if (!available) listModels.mockResolvedValue([]);
        if (available === 'catalog-error') listModels.mockRejectedValue(new Error('Auth refresh'));
        const store = createMockProcessStore();
        const task = {
            id: 'auto-tier', type: 'chat', priority: 'normal', status: 'running', createdAt: 0,
            payload: { kind: 'chat', mode: 'autopilot', prompt: 'Fix the bug.', context: { autoProviderRouting: { requested: true } } },
            config: { afterEffortTier: 'low' },
        } as unknown as QueuedTask;
        const execute = vi.fn(async () => ({ response: 'done' }));
        const runner = new ProcessLifecycleRunner(store, undefined, () => undefined, 'claude');
        const run = runner.run(task, {
            cancelledTasks: new Set(), executeFollowUpFn: async () => undefined, executeByTypeFn: execute,
            getWorkingDirectoryFn: () => undefined,
            resolveDefaultProvider: async () => ({ provider: 'copilot', selectedByAuto: true, fallbackUsed: false, decisions: [], warnings: [] }),
            getEffortTiersForProvider: () => ({ low: { model: 'gpt-5.6-terra' } }),
        });
        if (available) {
            expect((await run).success).toBe(true);
            expect(task.config.model).toBe(available === 'catalog-error' ? 'gpt-5.6-terra' : 'gpt-6.1-terra');
            expect(execute).toHaveBeenCalledOnce();
        } else {
            await expect(run).rejects.toThrow(/No compatible Auto model.*Choose an available model/);
            expect(execute).not.toHaveBeenCalled();
        }
    });
});
