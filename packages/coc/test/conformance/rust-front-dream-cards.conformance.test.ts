/**
 * Dream cards must be the same whoever answers: coc-server's list must match
 * Node's, and a review must give the same card. Runs with
 * COC_CONFORMANCE_TARGET=rust-front.
 */
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AutomationService } from '@plusplusoneplusplus/coc-api';
import { DreamStore, type DreamCard } from '@plusplusoneplusplus/coc-native';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import { oneServiceAnswer, sameServiceAnswer } from './front-parity';
import { rustFrontUnavailable, startRustFront, type RustFront } from './targets';

const selected = (process.env.COC_CONFORMANCE_TARGET ?? '').split(',').map(n => n.trim().toLowerCase()).includes('rust-front');
const why = !selected ? 'COC_CONFORMANCE_TARGET does not include rust-front' : rustFrontUnavailable();

const REPO = 'ws-dreams';
interface Listed { cards?: { id: string; status: string }[]; automationId?: string; code?: string; message?: string }

describe.skipIf(why !== undefined)(`Rust front dream cards${why ? ` [skipped: ${why}]` : ''}`, () => {
    let front: RustFront;
    let off: RustFront;
    let database: SqliteProcessStore;
    let store: DreamStore;
    let made = 0;

    const list = (request: object, of = front) => sameServiceAnswer<Listed>(of.url, AutomationService, 'listDreamCards', request);
    async function card(visible = true): Promise<DreamCard> {
        made += 1;
        const candidate = await store.createCandidate({
            workspaceId: REPO, category: 'product-improvement',
            sourceRanges: [{ processId: `chat-${made}`, startTurnIndex: 0, endTurnIndex: made }],
            observedPattern: `The user repeatedly asks for "reviews" of généré suggestions ${made}.`,
            whyItMatters: 'Reviewable suggestions reduce accidental product churn.',
            recommendation: `Add a dedicated review surface for generated suggestions ${made}.`,
            expectedImpact: 'Users can approve or dismiss suggestions with less switching.',
            confidence: 0.91,
            notAlreadyCoveredRationale: 'The existing flow tracks committed work, not suggestions.',
        });
        return visible ? store.promoteCandidate(REPO, candidate.id, { criticRationale: 'Concrete and actionable.' }) : candidate;
    }
    /** Runs a review on one card in Node and on another in coc-server; the answers must match but for what tells the cards apart. */
    async function review(change: object, cards?: [string, string], more: object = {}): Promise<{ status: number; body: { code?: string; message?: string; card?: Record<string, unknown> } }> {
        const [a, b] = cards ?? [(await card()).id, (await card()).id];
        const run = async (id: string, node: boolean) => {
            const { status, body, byFront } = await oneServiceAnswer(front.url, AutomationService, 'updateDreamCard', { card: { id, repoId: REPO, ...change }, updateMask: 'status', ...more }, node);
            expect(byFront, JSON.stringify(change)).toBe(!node);
            const text = JSON.stringify(body).replaceAll(id || 'no id', '<id>').replace(/"\d{4}-[^"]+Z"/g, '"<time>"').replace(/suggestions \d+/g, 'suggestions')
                .replace(/"dedupFingerprint":"[^"]*"/, '"dedupFingerprint":"<own>"').replace(/"sourceRanges":\[[^\]]*\]/, '"sourceRanges":[]');
            return { status, body: JSON.parse(text) as { code?: string; message?: string; card?: Record<string, unknown> } };
        };
        const fromNode = await run(a, true);
        const fromRust = await run(b, false);
        expect(fromRust, JSON.stringify(change)).toEqual(fromNode);
        return fromRust;
    }

    beforeAll(async () => {
        const env = { COC_SERVICE_OWNER_AUTOMATION_SERVICE: 'server', COC_STORE_OWNER_SCHEDULES: 'server', COC_STORE_OWNER_SQLITE: 'server' };
        [front, off] = await Promise.all([
            startRustFront('127.0.0.1', env, false, undefined, ['dreams:', '  enabled: true']), startRustFront('127.0.0.1', env),
        ]);
        database = new SqliteProcessStore({ dbPath: path.join(front.dataDir, 'processes.db') });
        store = new DreamStore({ db: database.getDatabase() });
    }, 90_000);

    afterAll(async () => {
        database?.close();
        await Promise.all([front?.close(), off?.close()]);
    });

    it('list the cards of a repo', async () => {
        expect((await list({ repoId: REPO })).cards).toBeUndefined();
        const shown = await card();
        const hidden = await card(false);
        expect((await list({ repoId: REPO })).cards!.map(c => c.id)).toEqual([shown.id]);
        expect((await list({ repoId: REPO, includeHidden: true })).cards).toHaveLength(2);
        expect((await list({ repoId: REPO, statuses: [' candidate , ', 'candidate'] })).cards!.map(c => c.id)).toEqual([hidden.id]);
        expect(await list({ repoId: REPO, statuses: ['visible,nope'] })).toMatchObject({ code: 'invalid_argument', message: 'Invalid dream card status: nope' });
        expect(await list({})).toMatchObject({ code: 'invalid_argument' });
        expect(await list({ repoId: REPO }, off)).toMatchObject({ code: 'failed_precondition' });
    }, 60_000);

    it('review a card', async () => {
        const approved: [string, string] = [(await card()).id, (await card()).id];
        expect((await review({ status: 'approved' }, approved)).body.card).toMatchObject({ status: 'approved', approvedAt: '<time>' });
        expect(await review({ status: 'approved' }, approved)).toMatchObject({ body: { code: 'failed_precondition' } });
        const conversion = { artifactType: 'work-item', artifactId: ' 12 ', artifactUrl: ' https://example.com/12 ' };
        expect((await review({ status: 'converted', conversion }, approved)).body.card).toMatchObject({ status: 'converted', conversion: { artifactId: '12' } });
        await review({ status: 'converted', conversion: { artifactType: 'other', artifactId: 'x' } });
        for (const refused of [undefined, { artifactType: 'nope', artifactId: 'x' }, { artifactType: 'note', artifactId: ' ' }]) {
            expect(await review({ status: 'converted', conversion: refused })).toMatchObject({ body: { code: 'invalid_argument' } });
        }
        await review({ status: 'dismissed' });
        expect((await review({ status: 'dismissed', dedupRationale: ' done ' })).body.card).toMatchObject({ dedupRationale: 'done' });
        await review({ status: 'superseded', dedupRationale: 'same', supersededByCardId: approved[0] });
        await review({ status: 'superseded', dedupRationale: 'same' }, [(await card(false)).id, (await card(false)).id]);
        for (const status of ['superseded', 'visible', '']) {expect(await review({ status })).toMatchObject({ body: { code: 'invalid_argument' } });}
        await review({ status: 'approved' }, ['card-1', 'card-1']);
        await review({ status: 'approved' }, ['dream-card-1-abcdef', 'dream-card-1-abcdef']);
        await review({ status: 'approved' }, ['', '']);
        await review({ status: 'approved' }, undefined, { updateMask: 'status,category' });
        await review({ status: 'approved' }, undefined, { updateMask: '' });
        await list({ repoId: REPO, includeHidden: true });
    }, 60_000);
});
