import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { claimRepoGroupOrchestrator, readRepoGroup } from '../../src/server/workspaces/repo-group-workspace';

const GROUP = 'group-app';

describe('claimRepoGroupOrchestrator', () => {
    let dataDir: string;
    const live = new Set<string>();
    const store = { getProcess: async (id: string) => (live.has(id) ? { id } : undefined) } as unknown as ProcessStore;

    beforeEach(() => {
        dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-claim-'));
        fs.mkdirSync(path.join(dataDir, 'repos', GROUP), { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'repos', GROUP, 'group.json'), JSON.stringify({ name: 'App', members: [] }));
        live.clear();
    });
    afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

    it('keeps the first chat while it is still queued and has no process yet', async () => {
        const queued = new Set(['queue_a']);
        expect(await claimRepoGroupOrchestrator(dataDir, store, GROUP, 'queue_a', id => queued.has(id))).toBe('queue_a');
        expect(await claimRepoGroupOrchestrator(dataDir, store, GROUP, 'queue_b', id => queued.has(id))).toBe('queue_a');
        expect(readRepoGroup(dataDir, GROUP)?.orchestratorProcessId).toBe('queue_a');
    });

    it('hands over when the earlier orchestrator is neither queued nor a process', async () => {
        await claimRepoGroupOrchestrator(dataDir, store, GROUP, 'queue_a');
        expect(await claimRepoGroupOrchestrator(dataDir, store, GROUP, 'queue_b')).toBe('queue_b');
        live.add('queue_b');
        expect(await claimRepoGroupOrchestrator(dataDir, store, GROUP, 'queue_c')).toBe('queue_b');
    });
});
