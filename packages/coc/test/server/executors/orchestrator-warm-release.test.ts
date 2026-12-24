import { describe, it, expect, vi } from 'vitest';
import { closeWarm, releaseOrchestratorWarmClients, type WarmClientProviders } from '../../../src/server/executors/orchestrator-profile';

const server = vi.hoisted(() => ({ closeWarm: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../src/server/executors/server-turns', () => ({ serverTurns: () => server }));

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

    it('evicts a deleted chat even when it is not an orchestrator', () => {
        const { registry, copilot } = providers();
        releaseOrchestratorWarmClients({ type: 'process-removed', process: { id: 'p', metadata: {} } as any }, registry);
        expect(copilot.evictWarm).toHaveBeenCalledWith({ warmKey: 'p' });
    });

    it('ignores events without a chat', () => {
        const { registry, copilot } = providers();
        releaseOrchestratorWarmClients({ type: 'processes-cleared' }, registry);
        expect(copilot.evictWarm).not.toHaveBeenCalled();
    });

    it('closes on every provider and coc-server, logging failures', async () => {
        const { registry, copilot, codex } = providers();
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await closeWarm(['never-opened'], registry);
            expect(copilot.evictWarm).toHaveBeenCalledWith({ warmKey: 'never-opened' });
            expect(codex.evictWarm).toHaveBeenCalledWith({ warmKey: 'never-opened' });
            expect(server.closeWarm).toHaveBeenCalledWith(['never-opened']);
            expect(log).toHaveBeenCalled();
        } finally {
            log.mockRestore();
        }
    });

    it('closes only held clients from a batch and calls coc-server once', async () => {
        const ids = Array.from({ length: 50 }, (_, i) => `chat-${i}`);
        const evictWarm = vi.fn().mockResolvedValue(undefined);
        const registry: WarmClientProviders = {
            getProviderNames: () => ['copilot'],
            get: () => ({ evictWarm, warmClientKeys: () => ['chat-27', 'other-project'] }),
        };
        server.closeWarm.mockClear();
        releaseOrchestratorWarmClients({ type: 'processes-removed', processIds: ids }, registry);
        await vi.waitFor(() => expect(evictWarm).toHaveBeenCalledWith({ warmKey: 'chat-27' }));
        expect(evictWarm).toHaveBeenCalledOnce();
        expect(server.closeWarm).toHaveBeenCalledOnce();
        expect(server.closeWarm).toHaveBeenCalledWith(ids);
    });
});
