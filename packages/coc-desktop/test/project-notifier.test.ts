import { describe, expect, it, vi } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { ProjectNotificationSchema, type ProjectNotification } from '@plusplusoneplusplus/coc-api';
import { projectNotificationHash, startProjectNotifier } from '../src/project-notifier';

type Ev = { event: { case?: string; value?: unknown } };

function stream() {
    const queue: Ev[] = [];
    let wake: (() => void) | undefined;
    const iterable = async function* (signal: AbortSignal) {
        while (!signal.aborted) {
            const next = queue.shift();
            if (next) { yield next; continue; }
            await new Promise<void>(resolve => { wake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }); });
        }
    };
    return {
        watch: vi.fn(iterable),
        emit(e: Ev) { queue.push(e); wake?.(); },
    };
}

const note = (patch: Partial<ProjectNotification> = {}) => create(ProjectNotificationSchema, {
    projectId: 'group-p', projectName: 'Platform', chatId: 'c1', kind: 'needs_input', title: 'Fix login', body: 'Which branch?', threadId: 'sandbox:L1', ...patch,
});

function harness(focused = false) {
    const s = stream();
    const shown: Array<{ title: string; body: string; onClick: () => void; closed: boolean }> = [];
    const openHash = vi.fn();
    const notifier = startProjectNotifier({
        baseUrl: 'http://127.0.0.1:1', watch: s.watch, retryDelaysMs: [1],
        show: n => { const entry = { ...n, closed: false }; shown.push(entry); return { close: () => { entry.closed = true; } }; },
        isFocused: () => focused, openHash,
    });
    return { s, shown, openHash, notifier };
}

describe('project notifier', () => {
    it('builds the dashboard hash for a notification', () => {
        expect(projectNotificationHash(note({ projectChat: true, chatId: 'orch' }))).toBe('#repos/group-p/chats/orch');
        expect(projectNotificationHash(note())).toBe('#repos/group-p/project?thread=sandbox%3AL1');
    });

    it('shows a notification per chat, replacing the earlier one, and opens the chat on click', async () => {
        const { s, shown, openHash, notifier } = harness();
        s.emit({ event: { case: 'notification', value: note() } });
        await vi.waitFor(() => expect(shown).toHaveLength(1));
        expect(shown[0]).toMatchObject({ title: 'Fix login · Platform', body: 'Which branch?' });
        s.emit({ event: { case: 'notification', value: note({ body: 'Decision: Keep SQLite?' }) } });
        await vi.waitFor(() => expect(shown).toHaveLength(2));
        expect(shown[0].closed).toBe(true);
        shown[1].onClick();
        expect(openHash).toHaveBeenCalledWith('#repos/group-p/project?thread=sandbox%3AL1');
        expect(shown[1].closed).toBe(true);
        notifier.stop();
    });

    it('stays quiet while the window is focused', async () => {
        const { s, shown, notifier } = harness(true);
        s.emit({ event: { case: 'notification', value: note() } });
        s.emit({ event: { case: 'heartbeat', value: true } });
        await new Promise(r => setTimeout(r, 10));
        expect(shown).toHaveLength(0);
        notifier.stop();
    });

    it('stops when the server has no notifications', async () => {
        const { s, notifier } = harness();
        s.emit({ event: { case: 'ended', value: { code: 'unimplemented', message: '' } } });
        await new Promise(r => setTimeout(r, 10));
        expect(s.watch).toHaveBeenCalledTimes(1);
        notifier.stop();
    });
});
