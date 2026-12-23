/**
 * What coc-server's chat activity gets from this server, and that Rust turns
 * each event into the same activity: `watch_chat.rs` replays the same fixture.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { LiveStreamingTurn, ProcessOutputEvent } from '@plusplusoneplusplus/forge';
import { chatActivityFrontRegistration } from '../../../src/server/streaming/front-chat-activity';
import { streamChatActivity } from '../../../src/server/streaming/sse-handler';
import { createMockProcessStore, createProcessFixture } from '../../helpers/mock-process-store';

const FIXTURE = path.join(__dirname, '../../../../coc-native/rust/server/tests/fixtures/chat-activity.json');
interface Sent { kind: string; data: unknown }

function listeningStore() {
    const store = createMockProcessStore();
    const listeners = new Set<(event: ProcessOutputEvent) => void>();
    store.onProcessOutput.mockImplementation((_id: string, listener: (event: ProcessOutputEvent) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    });
    return { store, listeners, emit: (event: unknown) => listeners.forEach(listener => listener(event as ProcessOutputEvent)) };
}

describe('chat activity for coc-server', () => {
    it('every event becomes the activity recorded for Rust', async () => {
        const golden = JSON.parse(fs.readFileSync(FIXTURE, 'utf-8')) as { event: ProcessOutputEvent; sent: Sent[] }[];
        const { store, emit } = listeningStore();
        store.processes.set('chat', createProcessFixture({ id: 'chat', status: 'running', conversationTurns: [] }));
        let sent: Sent[] = [];
        let close = () => {};
        await streamChatActivity('chat', {}, { store }, {
            send: (kind, data) => { sent.push({ kind, data }); }, end: () => {}, onClose: cleanup => { close = cleanup; },
        });
        const recorded = golden.map(({ event }) => {
            sent = [];
            emit(event);
            return { event, sent };
        });
        close();
        // As text: the order of the fields counts.
        expect(recorded.map(line => JSON.stringify(line))).toEqual(golden.map(line => JSON.stringify(line)));
    });

    function open(body: Record<string, unknown>, flush?: () => Promise<void>) {
        const { store, listeners, emit } = listeningStore();
        let live: LiveStreamingTurn | undefined = { content: 'So far', timeline: [] };
        store.requestFlush = vi.fn(flush ?? (async () => {}));
        store.getLiveStreamingTurn = () => live;
        const unregister = vi.fn();
        const warmBridge = { register: vi.fn(() => unregister), getCurrentStatus: () => 'warm' as const };
        const tasks = { backgroundAgents: [], backgroundShells: [], backgroundTotalActive: 1, backgroundWaitingForDrain: true };
        const lines: unknown[] = [];
        const stop = chatActivityFrontRegistration({ store, warmBridge, backgroundTasks: { get: () => tasks } })
            .streams!['chat-activity'](body, line => { lines.push(structuredClone(line)); });
        return { store, listeners, emit, lines, stop, warmBridge, unregister, tasks, setLive: (turn: typeof live) => { live = turn; } };
    }

    it('starts with the reply so far, then sends each event after it', async () => {
        let flushed = () => {};
        const { store, listeners, emit, lines, stop, warmBridge, unregister, tasks, setLive } = open({ chatId: 'c', provider: 'codex' }, () => new Promise(resolve => { flushed = resolve; }));
        setLive({ content: 'So far and more', timeline: [] });
        expect(lines).toEqual([]);
        flushed();
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        emit({ type: 'chunk', content: '!' });
        expect(lines).toEqual([{ live: { content: 'So far and more', timeline: [] }, backgroundTasks: tasks, warm: 'warm' }, { type: 'chunk', content: '!' }]);
        expect(warmBridge.register).toHaveBeenCalledWith({ store, processId: 'c', provider: 'codex' });
        stop!();
        expect(listeners.size).toBe(0);
        expect(unregister).toHaveBeenCalledOnce();
    });

    it('with warmOnly sends only the warm state and stores nothing', async () => {
        const { store, emit, lines } = open({ chatId: 'c', provider: 'codex', warmOnly: true });
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        emit({ type: 'chunk', content: '!' });
        emit({ type: 'warm-status', warmStatus: 'active' });
        expect(lines.slice(1)).toEqual([{ type: 'warm-status', warmStatus: 'active' }]);
        expect(store.requestFlush).not.toHaveBeenCalled();
    });

    it('a reader that leaves before the reply is stored is never followed', async () => {
        let flushed = () => {};
        const { listeners, lines, stop } = open({ chatId: 'c', provider: 'codex' }, () => new Promise(resolve => { flushed = resolve; }));
        stop!();
        flushed();
        await new Promise(resolve => setImmediate(resolve));
        expect(lines).toEqual([]);
        expect(listeners.size).toBe(0);
    });

    it('sends the reply each time it has grown, not for each piece', async () => {
        const { store, listeners, emit } = listeningStore();
        let live: LiveStreamingTurn | undefined;
        store.getLiveStreamingTurn = () => live;
        const lines: unknown[] = [];
        const say = (content: string) => {
            live = { content, timeline: [] };
            emit({ type: 'chunk', content: 'x' });
        };
        const stop = chatActivityFrontRegistration({ store }).streams!['chat-reply']({ chatId: 'c' }, line => { lines.push(structuredClone(line)); });
        say('a');
        await vi.waitFor(() => expect(lines).toHaveLength(1));
        for (const content of ['ab', 'abc', 'abcd']) {say(content);}
        await vi.waitFor(() => expect(lines).toHaveLength(2));
        expect(lines).toEqual([{ content: 'a', timeline: [] }, { content: 'abcd', timeline: [] }]);
        // Its last piece came with the end of the turn: the stored reply has it.
        live = undefined;
        emit({ type: 'chunk', content: 'x' });
        await new Promise(resolve => setTimeout(resolve, 150));
        expect(lines).toHaveLength(2);
        stop!();
        expect(listeners.size).toBe(0);
    });

    it('refuses a body without a chat', () => {
        expect(open({ provider: 'codex' }).stop).toBeUndefined();
    });
});
