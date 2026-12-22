/**
 * N-API boundary tests for what the Teams and WhatsApp bridges save.
 *
 * `rust/core/tests/messaging_state.rs` pins the Rust to the TypeScript it
 * replaced; this checks what the wrapper adds: live user states, the images
 * behind each batch, error classes, and missing fields.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { InboundImage } from '../src/inbound-image-download';
import { loadNativeAddon } from '../src/loader';
import {
    chunkEchoMatches, desktopResultLabel, isMessagingJobOrigin, jobNoticesToKeep, MAX_MESSAGING_IMAGES,
    MAX_PENDING_IMAGE_CONTEXTS, PENDING_IMAGE_TTL_MS, PendingImages, PendingImagesError, type PendingImageScope,
    readDesktopResultMarker, readJobNoticeLedger, readTeamsChannelBinding, readWhatsAppReceipts, saveMessagingRows,
    saveTeamsChannelBinding, TeamsAttemptStore, TeamsChannelBindingError, TeamsUserStateStore, WhatsAppSelection,
} from '../src/messaging-state';
import type * as Bindings from '../src/native-bindings';
import { NativeDatabase } from '../src/sqlite';

let dir: string;
const at = (name: string) => path.join(dir, name);
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'messaging-state-')); });
afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
});

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../rust/core/tests/fixtures/messaging_state/golden.json'), 'utf8'));

describe('WhatsApp state', () => {
    it('saves the selection and own message ids', () => {
        const selection = new WhatsAppSelection(at('state.json'));
        expect([selection.selectedRepo, selection.topic('ws')]).toEqual([null, null]);
        selection.selectRepo('ws');
        selection.selectTopic('ws', 'p');
        selection.selectTopic('other', null);
        selection.recordOutbound('m');
        expect(() => selection.recordOutbound('')).toThrow('WhatsApp send did not return a message ID');
        const restored = new WhatsAppSelection(at('state.json'));
        expect([restored.selectedRepo, restored.topic('ws'), restored.topic('other'), restored.isOutbound('m'), restored.isOutbound('n')])
            .toEqual(['ws', 'p', null, true, false]);
        fs.writeFileSync(at('state.json'), '{');
        expect(() => new WhatsAppSelection(at('state.json'))).toThrow('Invalid WhatsApp selection state');
    });

    it('reads back saved receipts and rejects malformed ones', () => {
        const row = { groupJid: 'g', workspaceId: 'ws', processId: 'p', taskId: 't', inboundId: 'i', outboundIds: [], nextPart: 0, status: 'queued' as const };
        expect(readWhatsAppReceipts(at('deep/rows.json'), 'ws')).toEqual([]);
        saveMessagingRows(at('deep/rows.json'), [{ ...row, header: undefined }]);
        expect(readWhatsAppReceipts(at('deep/rows.json'), 'ws')).toEqual([row]);
        expect(() => readWhatsAppReceipts(at('deep/rows.json'), 'other')).toThrow('Invalid WhatsApp binding receipts');
    });
});

describe('Teams state', () => {
    it('keeps a returned user state current', () => {
        const store = new TeamsUserStateStore(dir);
        const state = store.get('u');
        expect(state).toEqual({ selectedRepo: null, selectedTopic: null, lastActiveTopic: null });
        expect(store.update('u', { selectedRepo: 'r', selectedTopic: undefined, lastActiveTopic: 't' })).toBe(state);
        store.update('u', { lastActiveTopic: null });
        expect(state).toEqual({ selectedRepo: 'r', selectedTopic: null, lastActiveTopic: null });
        expect(new TeamsUserStateStore(dir).get('u')).toEqual(state);
    });

    it('binds channels and names bindings it cannot rely on', () => {
        const file = at('channels.json');
        const identity = { accountKey: 'a', teamId: 't', channelId: 'c' };
        expect(readTeamsChannelBinding(file, identity)).toBeNull();
        saveTeamsChannelBinding(file, identity, { workspaceId: 'ws', processId: 'p' });
        expect(readTeamsChannelBinding(file, identity)).toEqual({ workspaceId: 'ws', processId: 'p' });
        fs.writeFileSync(file, '{');
        expect(() => readTeamsChannelBinding(file, identity)).toThrow(TeamsChannelBindingError);
        expect(() => saveTeamsChannelBinding(file, identity, { workspaceId: 'ws', processId: 'p' })).toThrow(TeamsChannelBindingError);
    });

    it('keeps attempts in the shared database', () => {
        const db = new NativeDatabase(':memory:');
        const store = new TeamsAttemptStore(db, () => new Date('2026-01-01T00:00:00Z'));
        const id = store.start();
        store.phase(id, 'connected');
        store.event(id, 'inbound-skipped', 'own');
        store.poll(id, 'failure');
        store.finish(id, 'failed', 'polling');
        store.send(id, 'accepted');
        expect(new TeamsAttemptStore(db, () => new Date('2026-01-01T00:00:00Z')).list()).toEqual([expect.objectContaining({
            id, stage: 'connected', result: 'failed', failureCategory: 'polling', degraded: true,
            totals: { 'inbound-skipped': 1, 'poll-failed': 1 },
        })]);
        db.close();
    });
});

describe('job notices', () => {
    it('reads the ledger, origins and kept rows', () => {
        const row = { processId: 'p', workspaceId: 'ws', origin: { connector: 'teams', chatKey: 'c' }, createdAt: '2026-01-01T00:00:00Z', done: [], pending: [], noticeIds: [] };
        fs.writeFileSync(at('archived.json'), JSON.stringify([row]));
        expect(readJobNoticeLedger(at('native.json'), at('archived.json'), 'ws')).toEqual([row]);
        expect(fs.existsSync(at('native.json'))).toBe(true);
        expect(() => readJobNoticeLedger(at('native.json'), at('archived.json'), 'x')).toThrow('Invalid messaging job notices for workspace x');
        const rows = [{ createdAt: 'soon' }, row];
        expect(jobNoticesToKeep(rows, Date.parse(row.createdAt))).toEqual([row]);
        expect([undefined, null, 'x', {}, row.origin].map(isMessagingJobOrigin)).toEqual([false, false, false, false, true]);
    });

    it('reads desktop result markers', () => {
        expect(readDesktopResultMarker('whatsapp', 'CoC · Desktop result · Receipt r · Part 1/2 body')).toEqual({ receipt: 'r', part: 1, total: 2 });
        expect(readDesktopResultMarker('teams', 'hello')).toBeNull();
        expect(desktopResultLabel('r')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('recognizes echoes, encoded entities included', () => {
        for (const { teams, chunk, text, matches } of golden.echoes) {
            expect(chunkEchoMatches(teams ? 'teams' : 'whatsapp', chunk, text), text).toBe(matches);
        }
    });
});

describe('PendingImages', () => {
    const scope: PendingImageScope = { platform: 'teams', conversationId: 'c', senderId: 's', workspaceId: 'ws', chatId: null };
    const image = () => ({}) as InboundImage;
    const refusal = (run: () => unknown) => {
        try { run(); } catch (error) { return error instanceof PendingImagesError ? error.code : error; }
        return undefined;
    };

    it('hands over the images themselves, in order, once', () => {
        const pending = new PendingImages();
        const [a, b, c] = [image(), image(), image()];
        expect(pending.add(scope, 'm1', [a, b])).toEqual({ duplicate: false });
        expect(pending.add(scope, 'm1', [a, b])).toEqual({ duplicate: true });
        pending.add(scope, 'm2', [c]);
        expect([pending.has(scope), pending.count(scope)]).toEqual([true, 3]);
        const taken = pending.take(scope)!;
        expect([taken[0] === a, taken[1] === b, taken[2] === c, taken.length]).toEqual([true, true, true, 3]);
        expect([pending.has(scope), pending.take(scope)]).toEqual([false, undefined]);
    });

    it('drops the images of every batch that ends', () => {
        vi.useFakeTimers();
        const pending = new PendingImages();
        const held = () => (pending as unknown as { images: Map<number, unknown> }).images.size;
        pending.add(scope, 'm1', [image()]);
        expect(refusal(() => pending.take({ ...scope, chatId: 'p' }))).toBe('binding-changed');
        expect(held()).toBe(0);
        pending.add(scope, 'm2', [image()]);
        vi.advanceTimersByTime(PENDING_IMAGE_TTL_MS);
        expect(refusal(() => pending.add(scope, 'm3', [image()]))).toBe('expired');
        expect(held()).toBe(0);
        pending.add(scope, 'm4', [image()]);
        pending.discardConversation(scope);
        expect(held()).toBe(0);
        pending.add(scope, 'm5', [image()]);
        pending.dispose();
        expect(held()).toBe(0);
        expect(refusal(() => pending.add(scope, 'm6', [image()]))).toBe('cancelled');
    });

    it('states the limits Rust applies', () => {
        const rules = (loadNativeAddon() as unknown as typeof Bindings).pendingImageRules();
        expect([rules.maxImages, rules.ttlMs, rules.maxContexts]).toEqual([MAX_MESSAGING_IMAGES, PENDING_IMAGE_TTL_MS, MAX_PENDING_IMAGE_CONTEXTS]);
        for (const { code, message } of golden.pending.messages) expect(new PendingImagesError(code).message).toBe(message);
    });
});
