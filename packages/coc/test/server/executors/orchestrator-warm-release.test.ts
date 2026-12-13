import { describe, it, expect, vi } from 'vitest';
import { releaseOrchestratorWarmClients, type WarmClientProviders } from '../../../src/server/executors/orchestrator-profile';

function providers() {
    const copilot = { evictWarm: vi.fn().mockResolvedValue(undefined) };
    const codex = { evictWarm: vi.fn().mockRejectedValue(new Error('boom')) };
    const claude = {};
    const map: Record<string, object> = { copilot, codex, claude };
    const registry: WarmClientProviders = {
        getProviderNames: () => Object.keys(map),
        get: name => map[name],
    };
    return { registry, copilot, codex };
}

const orchestrator = (extra: Record<string, unknown> = {}) =>
    ({ id: 'orch-1', metadata: { orchestrator: true }, ...extra }) as any;

describe('releaseOrchestratorWarmClients', () => {
    it('evicts the warm client on every provider when an orchestrator is deleted', () => {
        const { registry, copilot, codex } = providers();
        releaseOrchestratorWarmClients({ type: 'process-removed', process: orchestrator() }, registry);
        expect(copilot.evictWarm).toHaveBeenCalledWith({ warmKey: 'orch-1' });
        expect(codex.evictWarm).toHaveBeenCalledWith({ warmKey: 'orch-1' });
    });

    it('evicts when an orchestrator is archived', () => {
        const { registry, copilot } = providers();
        releaseOrchestratorWarmClients({ type: 'process-updated', process: orchestrator({ archived: true }) }, registry);
        expect(copilot.evictWarm).toHaveBeenCalledTimes(1);
    });

    it('leaves a live orchestrator update alone', () => {
        const { registry, copilot } = providers();
        releaseOrchestratorWarmClients({ type: 'process-updated', process: orchestrator() }, registry);
        expect(copilot.evictWarm).not.toHaveBeenCalled();
    });

    it('ignores chats that are not orchestrators', () => {
        const { registry, copilot } = providers();
        releaseOrchestratorWarmClients({ type: 'process-removed', process: { id: 'p', metadata: {} } as any }, registry);
        releaseOrchestratorWarmClients({ type: 'processes-cleared' }, registry);
        expect(copilot.evictWarm).not.toHaveBeenCalled();
    });
});
