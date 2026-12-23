/**
 * N-API boundary tests for the Teams answer relay's records and sends.
 *
 * `rust/core/tests/teams_relay.rs` pins the Rust to the TypeScript it
 * replaced; this checks what the wrapper adds: receipts as objects, missing
 * values, answer steps, and receipts read as they are reached.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    chatIdFromStore, isSameTeamsUser, readTeamsChatSettings, saveTeamsChatSettings, storeConversationId,
    TeamsReceiptStore, teamsRequestOutcome, type TeamsAdmission,
} from '../src/teams-relay';

const NOW = Date.parse('2026-10-06T12:00:00Z');
let dir: string;
beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-relay-'));
});
afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
});

const root = { teamId: 't', channelId: 'c', id: 'm1' };
const request: TeamsAdmission = {
    workspaceId: 'ws', teamId: 't', channelId: 'c', messageId: 'm1', rootId: 'm1',
    taskId: 't1', processId: 'queue_t1', admissionOnly: false, pending: false,
};
function admitted(store: TeamsReceiptStore, patch: Partial<TeamsAdmission> = {}): string {
    const result = store.admit({ ...request, ...patch });
    if (!('file' in result)) throw new Error('Taken on before');
    return result.file;
}

describe('TeamsReceiptStore', () => {
    it('returns receipts as objects and missing ones as undefined', () => {
        const store = new TeamsReceiptStore(dir);
        const file = admitted(store);
        expect(store.get(file)).toEqual({
            file, version: 1, workspaceId: 'ws', teamId: 't', channelId: 'c', messageId: 'm1', rootId: 'm1',
            taskId: 't1', processId: 'queue_t1', status: 'admitting', createdAt: new Date(NOW).toISOString(),
        });
        expect(store.admit(request)).toEqual({ duplicateOf: 't1' });
        expect(store.unsettled().map(row => row.file)).toEqual([file]);
        expect([store.taskOf(root), store.fileOf('ws', root), store.starting('t', 'c', 't1')?.file, store.asking('queue_t1', 't1')?.file])
            .toEqual(['t1', file, file, file]);
        const other = { ...root, id: 'm2' };
        expect([
            store.get('x'), store.taskOf(other), store.fileOf('ws', other), store.starting('t', 'c', 'x'),
            store.asking('x', 'x'), store.thread(other), store.nextRetry(), store.release('x'),
        ]).toEqual(Array(8).fill(undefined));
        expect(() => store.setStatus('x', 'awaiting')).toThrow('Teams answer binding missing');
        store.discard(file);
        expect(store.hasMessage(root, false)).toBe(false);
    });

    it('selects a repo without a chat', () => {
        const store = new TeamsReceiptStore(dir);
        store.select(root, { workspaceId: 'ws', processId: null }, 'cmd');
        expect(store.thread(root)).toEqual({ selected: true, workspaceId: 'ws', released: false, chatReleased: false });
        expect([store.hasCommand(root, 'cmd'), store.hasCommand(root, 'x'), store.threadRoots('t', 'c')]).toEqual([true, false, ['m1']]);
        store.select(root, { workspaceId: 'ws', processId: 'queue_t1', taskId: 't1' });
        const restored = new TeamsReceiptStore(dir);
        restored.load(['ws']);
        expect(restored.thread(root)).toMatchObject({ processId: 'queue_t1', taskId: 't1' });
    });

    it('sends an answer step by step', () => {
        const store = new TeamsReceiptStore(dir);
        const file = admitted(store);
        store.acknowledgeTask('t1');
        const long = Array.from({ length: 900 }, (_, i) => `Line ${i} of a long answer.`).join('\n\n');
        expect(store.startAnswer(file, long)).toEqual({ kind: 'source' });
        const first = store.startAnswer(file, long, 'Repo a · Chat b');
        expect(first).toEqual({ kind: 'send', text: expect.stringContaining('Part 1/') });
        expect(store.get(file)?.status).toBe('sending');
        expect(store.partSent(file, '1')).toBe(true);
        expect(store.nextPart(file)).toEqual({ kind: 'send', text: expect.stringContaining('Part 2/') });
        expect(store.partRefused(file, 90_000)).toBe(true);
        store.endAnswer(file);
        expect(store.nextPart(file)).toEqual({ kind: 'done' });
        expect(store.nextRetry()).toBe(NOW + 90_000);
        expect([...store.due('t1')]).toEqual([]);
        vi.setSystemTime(NOW + 90_000);
        expect([...store.due()].map(row => row.file)).toEqual([file]);
        expect(store.startAnswer(file, 'Another answer')).toEqual({ kind: 'stopped', text: 'Saved answer changed during delivery' });
        expect(store.get(file)?.status).toBe('ambiguous');
    });

    it('reads due receipts as they are reached', () => {
        const store = new TeamsReceiptStore(dir);
        const files = ['m1', 'm2', 'm3'].map(messageId => admitted(store, { messageId, rootId: messageId }));
        store.acknowledgeTask('t1');
        const seen: string[] = [];
        for (const { file } of store.due('t1')) {
            seen.push(file);
            store.setStatus(files[1], 'delivered');
        }
        expect(seen).toEqual([files[0], files[2]]);
    });

    it('says what giving up a binding takes', () => {
        const store = new TeamsReceiptStore(dir);
        const file = admitted(store);
        const followUp = admitted(store, { messageId: 'm2', requestId: '00000000-0000-4000-8000-000000000000', taskId: 't2' });
        expect(store.release(followUp)).toEqual({ kind: 'shared' });
        store.setRelease(followUp, 'released');
        expect(store.release(followUp)).toEqual({ kind: 'done' });
        expect(store.release(file)).toEqual({ kind: 'last', origin: 't1' });
        store.setRelease(file, 'releasing');
        expect([store.releasing('ws', 'queue_t1'), store.unreleased().map(row => row.file)]).toEqual([true, [file]]);
    });

    it('rejects a malformed record', () => {
        const file = admitted(new TeamsReceiptStore(dir));
        fs.writeFileSync(file, '{');
        expect(() => new TeamsReceiptStore(dir).load(['ws'])).toThrow('Invalid Teams answer binding');
    });
});

it('tells how a request ended', () => {
    const state = { followUp: false, turnFound: true, answered: true, closed: false };
    expect([
        teamsRequestOutcome(state), teamsRequestOutcome({ ...state, taskStatus: 'running' }),
        teamsRequestOutcome({ ...state, chatStatus: 'completed' }), teamsRequestOutcome({ ...state, receiptStatus: 'cancelled' }),
        teamsRequestOutcome({ ...state, taskStatus: 'failed' }),
    ]).toEqual(['wait', 'wait', 'answer', 'cancelled', 'failed']);
});

it('keeps the Messages settings', () => {
    const file = path.join(dir, 'messaging/teams-chats.json');
    expect(readTeamsChatSettings(file)).toEqual({ groups: 'mentionsAndReplies', doNotDisturb: false, muted: [] });
    const settings = { groups: 'off' as const, doNotDisturb: true, muted: ['a'], storeAccount: { provider: 'teams', userId: 'u' } };
    saveTeamsChatSettings(file, settings);
    expect(readTeamsChatSettings(file)).toEqual(settings);
    saveTeamsChatSettings(file, { ...settings, storeAccount: undefined });
    expect(readTeamsChatSettings(file).storeAccount).toBeUndefined();
});

it('names chats in the local store', () => {
    expect(storeConversationId('19:a@b')).toBe('chat/19%3Aa%40b');
    expect([chatIdFromStore('chat/19%3Aa%40b'), chatIdFromStore('channel/x')]).toEqual(['19:a@b', undefined]);
    expect([isSameTeamsUser('8:orgid:u', 'u'), isSameTeamsUser('a', 'b')]).toEqual([true, false]);
});
