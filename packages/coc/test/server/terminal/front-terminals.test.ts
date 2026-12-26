import { describe, expect, it, vi } from 'vitest';
import { hasTerminals, terminalFrontRegistration } from '../../../src/server/terminal/front-terminals';
import { createMockProcessStore } from '../../helpers/mock-process-store';

describe('terminals that coc-server owns', () => {
    it('asks coc-server whether a repo has any', async () => {
        const call = vi.fn(async () => true as never);
        expect(await hasTerminals('ws', { call, configured: true })).toBe(true);
        expect(call).toHaveBeenCalledExactlyOnceWith('terminals', 'has-any', { repoId: 'ws' });
        expect(await hasTerminals('ws', { call, configured: false })).toBe(false);
        expect(call).toHaveBeenCalledTimes(1);
    });

    it('says where a repo is', async () => {
        const store = createMockProcessStore();
        vi.mocked(store.getWorkspaces).mockResolvedValue([{ id: 'ws', name: 'Repo', rootPath: '/repo' }]);
        const query = terminalFrontRegistration({ dataDir: '/data', store, terminalsEnabled: true }).queries!['terminal-context'];
        expect(await query({ repoId: 'ws' })).toEqual({ enabled: true, dataDir: '/data', rootPath: '/repo' });
        expect(await query({ repoId: 'none' })).toEqual({ enabled: true, dataDir: '/data', rootPath: undefined });
    });
});
