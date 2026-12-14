/**
 * Dream cards over AutomationService: ListDreamCards, UpdateDreamCard and
 * RunAutomation on a repo's dreams automation id, against a real DreamStore.
 */

import * as fs from 'fs/promises';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code, ConnectError } from '@connectrpc/connect';
import { AutomationRunStatus, AutomationService, createCocClient, createCocTransport, decodeAutomationId } from '@plusplusoneplusplus/coc-api';
import { createRpcHandler } from '../../src/server/rpc/rpc-handler';
import { registerAutomationService } from '../../src/server/rpc/automation-service';
import { DreamStore } from '../../src/server/dreams/dream-store';
import { createDreamOps } from '../../src/server/dreams/dream-ops';
import type { DreamCard } from '../../src/server/dreams/types';
import { sharedTestDatabase } from '../helpers/test-database';

const WS = 'ws-dream-rpc';
const OTHER_WS = 'ws-dream-rpc-other';

let seq = 0;

async function createVisibleCard(store: DreamStore, workspaceId = WS): Promise<DreamCard> {
    seq += 1;
    const candidate = await store.createCandidate({
        workspaceId,
        category: 'product-improvement',
        sourceRanges: [{ processId: `process-${workspaceId}-${seq}`, startTurnIndex: 0, endTurnIndex: 1 }],
        observedPattern: `The user repeatedly asks to review generated improvement suggestions ${seq}.`,
        whyItMatters: 'Reviewable suggestions reduce accidental product churn while preserving user control.',
        recommendation: `Add a dedicated review surface for generated improvement suggestions ${seq}.`,
        expectedImpact: 'Users can approve or dismiss suggestions with less context switching.',
        confidence: 0.91,
        notAlreadyCoveredRationale: 'The existing work item flow tracks committed work, not speculative suggestions.',
    });
    return store.promoteCandidate(workspaceId, candidate.id, { criticRationale: 'Evidence is concrete and actionable.' });
}

describe('Connect RPC: AutomationService dreams', () => {
    let tmpDir: string;
    let store: DreamStore;
    let dreamsEnabled: boolean;
    let enqueueRun: ReturnType<typeof vi.fn>;
    let server: http.Server;
    let client: ReturnType<typeof createCocClient<typeof AutomationService>>;

    beforeEach(async () => {
        seq = 0;
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'coc-dream-rpc-'));
        store = new DreamStore({ dataDir: tmpDir, db: sharedTestDatabase(tmpDir) });
        dreamsEnabled = true;
        enqueueRun = vi.fn();
        const dreams = createDreamOps({ store, enqueueRun, getDreamsEnabled: () => dreamsEnabled });
        const handleRpc = createRpcHandler(router => registerAutomationService(router, {
            dataDir: tmpDir,
            store: { getWorkspaces: async () => [] } as never,
            manager: {} as never,
            dreams,
        }));
        server = http.createServer((req, res) => { if (!handleRpc(req, res)) {res.writeHead(404).end();} });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        client = createCocClient(AutomationService, createCocTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
    });

    afterEach(async () => {
        await new Promise<void>(resolve => server.close(() => resolve()));
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const codeOf = (p: Promise<unknown>) => p.then(() => undefined, e => (e as ConnectError).code);

    it('is FailedPrecondition while the global dreams gate is off', async () => {
        dreamsEnabled = false;
        expect(await codeOf(client.listDreamCards({ repoId: WS }))).toBe(Code.FailedPrecondition);
        const automationId = (await (dreamsEnabled = true, client.listDreamCards({ repoId: WS }))).automationId;
        dreamsEnabled = false;
        expect(await codeOf(client.runAutomation({ id: automationId }))).toBe(Code.FailedPrecondition);
        expect(enqueueRun).not.toHaveBeenCalled();
    });

    it('lists only visible cards by default, one repo at a time, with the dreams automation id', async () => {
        const first = await createVisibleCard(store);
        await store.dismissCard(WS, first.id);
        await createVisibleCard(store, OTHER_WS);
        const next = await createVisibleCard(store);

        const res = await client.listDreamCards({ repoId: WS });
        expect(res.cards.map(c => c.id)).toEqual([next.id]);
        expect(res.cards[0]).toMatchObject({ repoId: WS, status: 'visible', category: 'product-improvement', confidence: 0.91 });
        expect(res.cards[0].sourceRanges[0]).toMatchObject({ chatId: `process-${WS}-3`, startTurnIndex: 0, endTurnIndex: 1 });
        expect(res.cards[0].createdAt).toBeDefined();
        expect(decodeAutomationId(res.automationId)).toEqual({ workspaceId: WS, scheduleId: 'dreams' });
    });

    it('filters hidden statuses for history review and rejects unknown statuses', async () => {
        const visible = await createVisibleCard(store);
        await store.approveCard(WS, visible.id);
        await createVisibleCard(store);
        const res = await client.listDreamCards({ repoId: WS, includeHidden: true, statuses: ['approved'] });
        expect(res.cards.map(c => [c.id, c.status])).toEqual([[visible.id, 'approved']]);
        expect(await codeOf(client.listDreamCards({ repoId: WS, statuses: ['nope'] }))).toBe(Code.InvalidArgument);
    });

    it('runs dreams now through RunAutomation and answers the queued task', async () => {
        enqueueRun.mockResolvedValueOnce({ id: 'dream-task-1', type: 'dream-run', status: 'queued' });
        const { automationId } = await client.listDreamCards({ repoId: WS });
        const res = await client.runAutomation({ id: automationId });
        expect(enqueueRun).toHaveBeenCalledWith(WS, {});
        expect(res.run).toMatchObject({ taskId: 'dream-task-1', status: AutomationRunStatus.RUNNING, trigger: 'manual' });
        expect(res.automation).toMatchObject({ id: automationId, name: 'Dreams', repoId: WS });
    });

    it('maps "not enabled for this repo" to FailedPrecondition', async () => {
        enqueueRun.mockRejectedValueOnce(new Error(`Dreaming is not enabled for workspace '${WS}'`));
        const { automationId } = await client.listDreamCards({ repoId: WS });
        expect(await codeOf(client.runAutomation({ id: automationId }))).toBe(Code.FailedPrecondition);
    });

    it('approves, dismisses, converts and supersedes cards through UpdateDreamCard', async () => {
        const mask = { paths: ['status'] };
        const approve = await createVisibleCard(store);
        expect((await client.updateDreamCard({ card: { id: approve.id, repoId: WS, status: 'approved' }, updateMask: mask })).card?.status).toBe('approved');

        const dismiss = await createVisibleCard(store);
        expect((await client.updateDreamCard({ card: { id: dismiss.id, repoId: WS, status: 'dismissed', dedupRationale: 'Already captured elsewhere.' }, updateMask: mask })).card)
            .toMatchObject({ status: 'dismissed', dedupRationale: 'Already captured elsewhere.' });

        const convert = await createVisibleCard(store);
        const converted = (await client.updateDreamCard({
            card: { id: convert.id, repoId: WS, status: 'converted', conversion: { artifactType: 'work-item', artifactId: 'WI-42', artifactUrl: '/work-items/WI-42' } },
            updateMask: mask,
        })).card;
        expect(converted).toMatchObject({ status: 'converted', conversion: { artifactType: 'work-item', artifactId: 'WI-42', artifactUrl: '/work-items/WI-42' } });

        const supersede = await createVisibleCard(store);
        expect((await client.updateDreamCard({
            card: { id: supersede.id, repoId: WS, status: 'superseded', supersededByCardId: convert.id, dedupRationale: 'Covered by the converted card.' },
            updateMask: mask,
        })).card).toMatchObject({ status: 'superseded', supersededByCardId: convert.id, dedupRationale: 'Covered by the converted card.' });
    });

    it('rejects invalid reviews without changing the card', async () => {
        const card = await createVisibleCard(store);
        const mask = { paths: ['status'] };
        expect(await codeOf(client.updateDreamCard({
            card: { id: card.id, repoId: WS, status: 'converted', conversion: { artifactType: 'invalid', artifactId: 'WI-1' } }, updateMask: mask,
        }))).toBe(Code.InvalidArgument);
        expect(await codeOf(client.updateDreamCard({ card: { id: card.id, repoId: WS, status: 'superseded' }, updateMask: mask }))).toBe(Code.InvalidArgument);
        expect(await codeOf(client.updateDreamCard({ card: { id: card.id, repoId: WS, status: 'approved' }, updateMask: { paths: ['recommendation'] } }))).toBe(Code.InvalidArgument);
        expect(await codeOf(client.updateDreamCard({ card: { id: 'missing-card', repoId: WS, status: 'approved' }, updateMask: mask }))).toBe(Code.NotFound);
        await expect(store.getCard(WS, card.id)).resolves.toMatchObject({ status: 'visible' });
    });
});
