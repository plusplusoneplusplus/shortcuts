import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { ChatPad, ChatPadRowInput } from '@plusplusoneplusplus/coc-shared/coc';
import { ChatPadCard, PAD_FLASH_MS } from '../../../../../src/react/features/chat/pad/ChatPadCard';
import {
    CHAT_PAD_VIEW_STORAGE_KEY,
    loadChatPadViewMode,
    useChatPadView,
} from '../../../../../src/react/features/chat/pad/chat-pad-view-state';
import type { ChatPadSaveResult } from '../../../../../src/react/features/chat/pad/useChatPad';

const row = (id: string, key: string, value: string) => ({ id, key, value, updatedAt: 't', updatedBy: 'ai' as const });
const EMPTY: ChatPad = { rows: [], note: '', revision: 0 };

type SaveFn = (rows: ChatPadRowInput[], note: string) => Promise<ChatPadSaveResult>;

interface HarnessApi {
    aiWrite: (pad: ChatPad, changed: string[]) => void;
    setPad: (pad: ChatPad) => void;
}

/** Owns pad + view state like ChatDetail will; saves through `save`. */
function Harness({ initial, save, processId = 'p1', api, mobile }: { initial: ChatPad; save: SaveFn; processId?: string; api: Partial<HarnessApi>; mobile?: boolean }) {
    const [pad, setPad] = useState(initial);
    const [changed, setChanged] = useState<string[]>([]);
    const [seq, setSeq] = useState(0);
    const view = useChatPadView(processId, seq);
    api.aiWrite = (next, ids) => { setPad(next); setChanged(ids); setSeq(s => s + 1); };
    api.setPad = setPad;
    return (
        <div>
            <button data-testid="reveal" onClick={view.reveal}>reveal</button>
            <ChatPadCard
                pad={pad}
                aiChangedRowIds={changed}
                aiWriteSeq={seq}
                mode={view.mode}
                onModeChange={view.setMode}
                revealed={view.revealed}
                mobile={mobile}
                onSave={async (rows, note) => {
                    const result = await save(rows, note);
                    if (result.ok || result.conflict) setPad(result.pad);
                    return result;
                }}
            />
        </div>
    );
}

/** A save that behaves like the server: assigns IDs and bumps the revision. */
function serverSave(): SaveFn & { calls: Array<{ rows: ChatPadRowInput[]; note: string }> } {
    let rev = 1;
    let n = 0;
    const calls: Array<{ rows: ChatPadRowInput[]; note: string }> = [];
    const fn = (async (rows: ChatPadRowInput[], note: string) => {
        calls.push({ rows, note });
        rev += 1;
        return { ok: true, pad: { rows: rows.map(r => row(r.id ?? `new${++n}`, r.key, r.value)), note, revision: rev } };
    }) as SaveFn & { calls: typeof calls };
    fn.calls = calls;
    return fn;
}

function renderPad(initial: ChatPad, save: SaveFn = serverSave(), processId = 'p1', mobile = false) {
    const api: Partial<HarnessApi> = {};
    const utils = render(<Harness initial={initial} save={save} processId={processId} api={api} mobile={mobile} />);
    return { ...utils, api: api as HarnessApi };
}

describe('ChatPadCard', () => {
    beforeEach(() => {
        localStorage.clear();
    });
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    it('is hidden while the pad is empty', () => {
        renderPad(EMPTY);
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        expect(screen.queryByTestId('chat-pad-pill')).toBeNull();
    });

    it('appears expanded on the first AI write and flashes the changed row for about 3s', () => {
        vi.useFakeTimers();
        const { api } = renderPad(EMPTY);
        act(() => api.aiWrite({ rows: [row('r1', 'Request ID', 'abc-123')], note: '', revision: 1 }, ['r1']));
        expect(screen.getByTestId('chat-pad-card')).toBeTruthy();
        expect(screen.getByTestId('chat-pad-value').textContent).toBe('abc-123');
        expect(screen.getByTestId('chat-pad-row-r1').getAttribute('data-flash')).toBe('true');
        act(() => { vi.advanceTimersByTime(PAD_FLASH_MS - 100); });
        expect(screen.getByTestId('chat-pad-row-r1').getAttribute('data-flash')).toBe('true');
        act(() => { vi.advanceTimersByTime(200); });
        expect(screen.getByTestId('chat-pad-row-r1').getAttribute('data-flash')).toBeNull();
    });

    it('copies a value and shows brief Copied feedback', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        renderPad({ rows: [row('r1', 'Region', 'westus2')], note: '', revision: 1 });
        fireEvent.click(screen.getByTestId('chat-pad-copy'));
        expect(writeText).toHaveBeenCalledWith('westus2');
        await waitFor(() => expect(screen.getByTestId('chat-pad-copy').textContent).toBe('Copied'));
    });

    it('clicking row or note text does not start editing, so the text can be selected', () => {
        const save = serverSave();
        renderPad({ rows: [row('r1', 'Region', 'westus')], note: 'paged', revision: 1 }, save);
        for (const id of ['chat-pad-key', 'chat-pad-value', 'chat-pad-note']) {
            const el = screen.getByTestId(id);
            expect(el.tagName).not.toBe('BUTTON');
            fireEvent.click(el);
            fireEvent.doubleClick(el);
        }
        expect(screen.queryByTestId('chat-pad-edit-key')).toBeNull();
        expect(screen.queryByTestId('chat-pad-edit-value')).toBeNull();
        expect(screen.queryByTestId('chat-pad-note-input')).toBeNull();
    });

    it('the pencil opens both fields with the value focused', () => {
        renderPad({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 }, serverSave());
        fireEvent.click(screen.getByTestId('chat-pad-edit'));
        expect((screen.getByTestId('chat-pad-edit-key') as HTMLInputElement).value).toBe('Region');
        expect(document.activeElement).toBe(screen.getByTestId('chat-pad-edit-value'));
        expect(screen.queryByTestId('chat-pad-edit')).toBeNull();
    });

    it('saves an inline value edit on Enter and on blur', async () => {
        const save = serverSave();
        renderPad({ rows: [row('r1', 'Region', 'westus'), row('r2', 'Account', 'contoso')], note: 'n', revision: 1 }, save);
        fireEvent.click(screen.getAllByTestId('chat-pad-edit')[0]);
        fireEvent.change(screen.getByTestId('chat-pad-edit-value'), { target: { value: 'eastus' } });
        fireEvent.keyDown(screen.getByTestId('chat-pad-edit-value'), { key: 'Enter' });
        await waitFor(() => expect(screen.queryByTestId('chat-pad-edit-value')).toBeNull());
        expect(save.calls[0]).toEqual({ rows: [{ id: 'r1', key: 'Region', value: 'eastus' }, { id: 'r2', key: 'Account', value: 'contoso' }], note: 'n' });

        fireEvent.click(screen.getAllByTestId('chat-pad-edit')[1]);
        fireEvent.change(screen.getByTestId('chat-pad-edit-key'), { target: { value: 'Tenant' } });
        fireEvent.blur(screen.getByTestId('chat-pad-edit-key'), { relatedTarget: screen.getByTestId('chat-pad-edit-value') });
        expect(save.calls).toHaveLength(1);
        fireEvent.blur(screen.getByTestId('chat-pad-edit-value'));
        await waitFor(() => expect(screen.queryByTestId('chat-pad-edit-key')).toBeNull());
        expect(save.calls[1].rows[1]).toEqual({ id: 'r2', key: 'Tenant', value: 'contoso' });
        expect(screen.getAllByTestId('chat-pad-key')[1].textContent).toBe('Tenant');
    });

    it('cancels an inline edit on Escape without saving', () => {
        const save = serverSave();
        renderPad({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 }, save);
        fireEvent.click(screen.getByTestId('chat-pad-edit'));
        fireEvent.change(screen.getByTestId('chat-pad-edit-value'), { target: { value: 'oops' } });
        fireEvent.keyDown(screen.getByTestId('chat-pad-edit-value'), { key: 'Escape' });
        expect(screen.queryByTestId('chat-pad-edit-value')).toBeNull();
        expect(screen.getByTestId('chat-pad-value').textContent).toBe('westus');
        expect(save.calls).toHaveLength(0);
    });

    it('adds a row with the key focused, and deletes a row', async () => {
        const save = serverSave();
        renderPad({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 }, save);
        fireEvent.click(screen.getByTestId('chat-pad-add'));
        const key = screen.getByTestId('chat-pad-edit-key');
        expect(document.activeElement).toBe(key);
        fireEvent.change(key, { target: { value: 'Incident' } });
        fireEvent.change(screen.getByTestId('chat-pad-edit-value'), { target: { value: 'INC-42' } });
        fireEvent.keyDown(screen.getByTestId('chat-pad-edit-value'), { key: 'Enter' });
        await waitFor(() => expect(screen.queryByTestId('chat-pad-row-new')).toBeNull());
        expect(save.calls[0].rows).toEqual([{ id: 'r1', key: 'Region', value: 'westus' }, { key: 'Incident', value: 'INC-42' }]);
        expect(screen.getAllByTestId('chat-pad-key').map(k => k.textContent)).toEqual(['Region', 'Incident']);

        fireEvent.click(screen.getAllByTestId('chat-pad-delete')[0]);
        await waitFor(() => expect(screen.getAllByTestId('chat-pad-key').map(k => k.textContent)).toEqual(['Incident']));
        expect(save.calls[1].rows).toEqual([{ id: 'new1', key: 'Incident', value: 'INC-42' }]);
    });

    it('drops a new row with an empty key instead of saving it', () => {
        const save = serverSave();
        renderPad({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 }, save);
        fireEvent.click(screen.getByTestId('chat-pad-add'));
        fireEvent.keyDown(screen.getByTestId('chat-pad-edit-key'), { key: 'Enter' });
        expect(screen.queryByTestId('chat-pad-row-new')).toBeNull();
        expect(save.calls).toHaveLength(0);
    });

    it('edits the note', async () => {
        const save = serverSave();
        renderPad({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 }, save);
        fireEvent.click(screen.getByTestId('chat-pad-note-add'));
        fireEvent.change(screen.getByTestId('chat-pad-note-input'), { target: { value: 'paged at 02:00' } });
        fireEvent.keyDown(screen.getByTestId('chat-pad-note-input'), { key: 'Enter' });
        await waitFor(() => expect(screen.getByTestId('chat-pad-note').textContent).toBe('paged at 02:00'));
        expect(save.calls[0].note).toBe('paged at 02:00');

        fireEvent.click(screen.getByTestId('chat-pad-note-edit'));
        expect((screen.getByTestId('chat-pad-note-input') as HTMLTextAreaElement).value).toBe('paged at 02:00');
    });

    it('on a 409 reloads the pad and keeps the draft open', async () => {
        const fresh: ChatPad = { rows: [row('r1', 'Region', 'westus'), row('r9', 'Trace ID', 't-9')], note: '', revision: 5 };
        const save = vi.fn<SaveFn>()
            .mockResolvedValueOnce({ ok: false, conflict: true, pad: fresh })
            .mockImplementationOnce(async (rows, note) => ({ ok: true, pad: { rows: rows.map(r => row(r.id!, r.key, r.value)), note, revision: 6 } }));
        renderPad({ rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 }, save);
        fireEvent.click(screen.getByTestId('chat-pad-edit'));
        fireEvent.change(screen.getByTestId('chat-pad-edit-value'), { target: { value: 'my draft' } });
        fireEvent.keyDown(screen.getByTestId('chat-pad-edit-value'), { key: 'Enter' });
        await waitFor(() => expect(screen.getByTestId('chat-pad-notice')).toBeTruthy());
        expect((screen.getByTestId('chat-pad-edit-value') as HTMLTextAreaElement).value).toBe('my draft');
        expect(screen.getByText('t-9')).toBeTruthy();

        fireEvent.keyDown(screen.getByTestId('chat-pad-edit-value'), { key: 'Enter' });
        await waitFor(() => expect(screen.queryByTestId('chat-pad-edit-value')).toBeNull());
        expect(save.mock.calls[1][0]).toEqual([{ id: 'r1', key: 'Region', value: 'my draft' }, { id: 'r9', key: 'Trace ID', value: 't-9' }]);
        expect(screen.queryByTestId('chat-pad-notice')).toBeNull();
    });

    it('collapses to a pill that pulses on AI writes, and keeps that state per chat', () => {
        const pad: ChatPad = { rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 };
        const first = renderPad(pad);
        fireEvent.click(screen.getByTestId('chat-pad-collapse'));
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        expect(screen.getByTestId('chat-pad-pill').textContent).toContain('1');
        expect(screen.getByTestId('chat-pad-pill').className).not.toContain('chat-pad-pulse');
        act(() => first.api.aiWrite({ rows: [...pad.rows, row('r2', 'Account', 'a')], note: '', revision: 2 }, ['r2']));
        expect(screen.getByTestId('chat-pad-pill').className).toContain('chat-pad-pulse');
        expect(screen.getByTestId('chat-pad-pill').textContent).toContain('2');
        first.unmount();

        renderPad(pad);
        expect(screen.getByTestId('chat-pad-pill')).toBeTruthy();
        cleanup();
        renderPad(pad, serverSave(), 'other-chat');
        expect(screen.getByTestId('chat-pad-card')).toBeTruthy();
        cleanup();
        renderPad(pad);
        fireEvent.click(screen.getByTestId('chat-pad-pill'));
        expect(screen.getByTestId('chat-pad-card')).toBeTruthy();
        expect(loadChatPadViewMode('p1')).toBe('expanded');
    });

    it('close hides the pad until the next AI write or a reopen, and is remembered', () => {
        const pad: ChatPad = { rows: [row('r1', 'Region', 'westus')], note: '', revision: 1 };
        const first = renderPad(pad);
        fireEvent.click(screen.getByTestId('chat-pad-close'));
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        first.unmount();

        const second = renderPad(pad);
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        act(() => second.api.aiWrite({ rows: [...pad.rows, row('r2', 'Account', 'a')], note: '', revision: 2 }, ['r2']));
        expect(screen.getByTestId('chat-pad-card')).toBeTruthy();
        fireEvent.click(screen.getByTestId('chat-pad-close'));
        fireEvent.click(screen.getByTestId('reveal'));
        expect(screen.getByTestId('chat-pad-card')).toBeTruthy();
    });

    it('reopening an empty pad shows it so the user can add rows', () => {
        renderPad(EMPTY);
        fireEvent.click(screen.getByTestId('reveal'));
        expect(screen.getByTestId('chat-pad-card')).toBeTruthy();
        expect(screen.getByTestId('chat-pad-add')).toBeTruthy();
    });

    it('caps its height at half the conversation and scrolls inside', () => {
        const rows = Array.from({ length: 60 }, (_, i) => row(`r${i}`, `Key ${i}`, `value ${i}`));
        renderPad({ rows, note: '', revision: 1 });
        expect(screen.getByTestId('chat-pad-card').style.maxHeight).toBe('50%');
        expect(screen.getByTestId('chat-pad-body').className).toContain('chat-pad-body');
        expect(screen.getAllByTestId('chat-pad-key')).toHaveLength(60);
    });
});

describe('ChatPadCard on mobile', () => {
    beforeEach(() => {
        localStorage.clear();
    });
    afterEach(() => {
        cleanup();
        vi.useRealTimers();
    });

    const PAD: ChatPad = { rows: [row('r1', 'Region', 'westus2'), row('r2', 'Request ID', 'abc-123')], note: '', revision: 1 };

    it('shows a pill instead of the floating card, and hides while empty', () => {
        const { api } = renderPad(EMPTY, serverSave(), 'p1', true);
        expect(screen.queryByTestId('chat-pad-pill')).toBeNull();
        act(() => api.aiWrite({ ...PAD }, ['r1']));
        expect(screen.getByTestId('chat-pad-pill').textContent).toContain('2');
        expect(screen.queryByTestId('chat-pad-card')).toBeNull();
        expect(screen.queryByTestId('bottomsheet-panel')).toBeNull();
    });

    it('tapping the pill opens a bottom sheet with the same controls, and saves edits', async () => {
        const save = serverSave();
        renderPad(PAD, save, 'p1', true);
        fireEvent.click(screen.getByTestId('chat-pad-pill'));
        const sheet = screen.getByTestId('bottomsheet-panel');
        const card = screen.getByTestId('chat-pad-card');
        expect(sheet.contains(card)).toBe(true);
        expect(card.className).toContain('chat-pad-sheet');
        expect(card.getAttribute('style')).toBeNull();
        for (const id of ['chat-pad-copy', 'chat-pad-delete', 'chat-pad-edit']) expect(screen.getAllByTestId(id)).toHaveLength(2);
        expect(screen.getByTestId('chat-pad-add')).toBeTruthy();
        expect(screen.getByTestId('chat-pad-note-add')).toBeTruthy();

        fireEvent.click(screen.getAllByTestId('chat-pad-edit')[0]);
        const input = screen.getByTestId('chat-pad-edit-value');
        fireEvent.change(input, { target: { value: 'eastus' } });
        fireEvent.keyDown(input, { key: 'Enter' });
        await waitFor(() => expect(save.calls).toHaveLength(1));
        expect(save.calls[0].rows[0]).toMatchObject({ id: 'r1', key: 'Region', value: 'eastus' });
        expect(screen.getByTestId('bottomsheet-panel')).toBeTruthy();
    });

    it('collapse closes the sheet back to the pill; close hides the pad', () => {
        renderPad(PAD, serverSave(), 'p1', true);
        fireEvent.click(screen.getByTestId('chat-pad-pill'));
        fireEvent.click(screen.getByTestId('chat-pad-collapse'));
        expect(screen.queryByTestId('bottomsheet-panel')).toBeNull();
        expect(screen.getByTestId('chat-pad-pill')).toBeTruthy();

        fireEvent.click(screen.getByTestId('chat-pad-pill'));
        fireEvent.click(screen.getByTestId('chat-pad-close'));
        expect(screen.queryByTestId('bottomsheet-panel')).toBeNull();
        expect(screen.queryByTestId('chat-pad-pill')).toBeNull();
        expect(loadChatPadViewMode('p1')).toBe('hidden');
    });

    it('tapping the backdrop closes the sheet', () => {
        renderPad(PAD, serverSave(), 'p1', true);
        fireEvent.click(screen.getByTestId('chat-pad-pill'));
        fireEvent.click(screen.getByTestId('bottomsheet-backdrop'));
        expect(screen.queryByTestId('bottomsheet-panel')).toBeNull();
        expect(screen.getByTestId('chat-pad-pill')).toBeTruthy();
    });

    it('"Show pad" from the header opens the sheet directly', () => {
        renderPad(EMPTY, serverSave(), 'p1', true);
        fireEvent.click(screen.getByTestId('reveal'));
        expect(screen.getByTestId('bottomsheet-panel').contains(screen.getByTestId('chat-pad-card'))).toBe(true);
    });

    it('the pill pulses on an AI write', () => {
        const { api } = renderPad(PAD, serverSave(), 'p1', true);
        act(() => api.aiWrite({ ...PAD, rows: [...PAD.rows, row('r3', 'Incident', '42')], revision: 2 }, ['r3']));
        expect(screen.getByTestId('chat-pad-pill').className).toContain('chat-pad-pulse');
    });
});

describe('chat pad view state storage', () => {
    beforeEach(() => localStorage.clear());

    it('defaults to expanded and tolerates bad stored JSON', () => {
        localStorage.setItem(CHAT_PAD_VIEW_STORAGE_KEY, '{not json');
        expect(loadChatPadViewMode('p1')).toBe('expanded');
        const { result } = renderHook(() => useChatPadView('p1', 0));
        act(() => result.current.setMode('collapsed'));
        expect(JSON.parse(localStorage.getItem(CHAT_PAD_VIEW_STORAGE_KEY)!)).toEqual({ p1: 'collapsed' });
        act(() => result.current.setMode('expanded'));
        expect(JSON.parse(localStorage.getItem(CHAT_PAD_VIEW_STORAGE_KEY)!)).toEqual({});
    });
});
