/**
 * Steer (Ctrl/Cmd+Enter) vs queue (Enter) while a turn is running: the client
 * shows exactly what the server did with the message.
 */
/* @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { renderHook, act } from '@testing-library/react';

// Hoisted spies referenced by the cloneRegistry mock.
const { compactSpy, sendSpy, getClientSpy } = vi.hoisted(() => {
    const compactSpy = vi.fn();
    const sendSpy = vi.fn().mockResolvedValue({});
    const getClientSpy = vi.fn((_ws: string | null | undefined) => ({
        processes: { compact: compactSpy, sendMessage: sendSpy },
    }));
    return { compactSpy, sendSpy, getClientSpy };
});

vi.mock('../../../src/react/repos/cloneRegistry', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../src/react/repos/cloneRegistry')>();
    return {
        ...actual,
        getCocClientForWorkspace: (ws: string | null | undefined) => getClientSpy(ws),
    };
});

import { useSendMessage } from '../../../src/react/features/chat/hooks/useSendMessage';
import type { UseSendMessageOptions } from '../../../src/react/features/chat/hooks/useSendMessage';
import { ChatPreferencesProvider } from '../../../src/react/contexts/ChatPreferencesContext';
import { parseSlashCommands, META_COMMANDS } from '../../../src/react/features/chat/slash-command-parser';
import { projectSteeringSections } from '../../../src/react/features/chat/conversation/steeringSections';
import { useFileAttachments } from '../../../src/react/features/chat/hooks/useFileAttachments';
import { useTextPaste } from '../../../src/react/features/chat/hooks/useTextPaste';
import { useAttachedContext } from '../../../src/react/features/chat/hooks/useAttachedContext';
import { getDraft } from '../../../src/react/features/chat/hooks/useDraftStore';
import { takePendingAttachments } from '../../../src/react/features/chat/hooks/pendingSendStore';

const WORKSPACE = 'ws-test';
const PROCESS = 'proc-1';

function makeOptions(overrides: Partial<UseSendMessageOptions> = {}): UseSendMessageOptions {
    return {
        processId: PROCESS,
        taskId: 'task-1',
        inputDisabled: false,
        sending: false,
        isActiveGeneration: false,
        setSending: vi.fn(),
        setError: vi.fn(),
        setSessionExpired: vi.fn(),
        setSuggestions: vi.fn(),
        setTurnsAndRef: vi.fn(),
        removeStreamingPlaceholder: vi.fn(),
        refreshConversation: vi.fn().mockResolvedValue(undefined),
        queueDispatch: vi.fn(),
        slashCommands: {
            // Real parser so the test exercises the actual /compact recognition.
            parseAndExtract: (text: string) => parseSlashCommands(text, [], META_COMMANDS),
            dismissMenu: vi.fn(),
        },
        followUpInputRef: { current: '' },
        setFollowUpInput: vi.fn(),
        selectedMode: 'ask',
        selectedModeRef: { current: 'ask' },
        images: [],
        clearImages: vi.fn(),
        clearPaste: vi.fn(),
        lastFailedMessageRef: { current: '' },
        setTask: vi.fn(),
        workspaceId: WORKSPACE,
        ...overrides,
    };
}

function wrapper({ children }: { children: React.ReactNode }) {
    return <ChatPreferencesProvider workspaceId={WORKSPACE}>{children}</ChatPreferencesProvider>;
}

beforeEach(() => {
    sessionStorage.clear();
    localStorage.clear();
    compactSpy.mockReset();
    sendSpy.mockReset().mockResolvedValue({});
    getClientSpy.mockClear();
    // Deterministic completion path for normal sends (no EventSource → refresh).
    (globalThis as any).EventSource = undefined;
});
afterEach(() => vi.restoreAllMocks());

function turnsHolder() {
    const state = { turns: [] as any[] };
    const setTurnsAndRef = vi.fn((update: any) => {
        state.turns = typeof update === 'function' ? update(state.turns) : update;
    });
    return { state, setTurnsAndRef };
}

describe('useSendMessage — steer while running', () => {
    it.each(['uuid', 'storage'])('sends even when %s is unavailable', async unavailable => {
        if (unavailable === 'uuid') vi.stubGlobal('crypto', {});
        else {
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage blocked'); });
            vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('Storage blocked'); });
        }
        try {
            const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'send anyway' } });
            const { result } = renderHook(() => useSendMessage(options), { wrapper });
            await act(async () => { await result.current.sendFollowUp(); });
            expect(sendSpy).toHaveBeenCalledTimes(1);
            expect(options.setError).not.toHaveBeenCalledWith(expect.stringContaining('Could not save'));
        } finally { vi.unstubAllGlobals(); }
    });

    it('restores failed images, paste and context after newer attachments without duplicating text', async () => {
        let reject!: (error: Error) => void;
        sendSpy.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
        const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'sent words' } });
        const file = (id: string) => ({ id, name: `${id}.png`, mimeType: 'image/png', category: 'image' as const,
            size: 1, dataUrl: `data:image/png;base64,${id}` });
        const { result } = renderHook(() => {
            const files = useFileAttachments();
            const paste = useTextPaste();
            const context = useAttachedContext();
            const send = useSendMessage({ ...options, images: files.images, toPayload: files.toPayload,
                getPastedContent: () => paste.pastedContent, getAttachedContext: context.getItems,
                clearImages: files.clearAttachments, clearPaste: paste.clearPaste, clearAttachedContext: context.clear,
                getComposerAttachments: () => ({ files: files.attachments, paste: paste.pastedContent, context: context.getItems() }),
                restoreComposerAttachments: snapshot => {
                    files.appendRestoredAttachments(snapshot.files);
                    paste.restorePaste(snapshot.paste);
                    context.restore(snapshot.context);
                },
            });
            return { files, paste, context, send };
        }, { wrapper });
        act(() => {
            result.current.files.restoreAttachments([file('old')]);
            result.current.paste.restorePaste('old paste');
            result.current.context.add(1, 'user', 'old context');
        });
        let send!: Promise<void>;
        act(() => { send = result.current.send.sendFollowUp(); });
        expect(result.current.files.attachments).toEqual([]);
        act(() => {
            result.current.files.restoreAttachments([file('new')]);
            result.current.paste.restorePaste('new paste');
            result.current.context.add(2, 'user', 'new context');
            options.followUpInputRef.current = 'new draft';
        });
        await act(async () => { reject(new Error('offline')); await send; });
        expect(result.current.files.attachments.map(item => item.id)).toEqual(['new', 'old']);
        expect(result.current.paste.pastedContent).toBe('new paste\n\nold paste');
        expect(result.current.context.items.map(item => item.snippet)).toEqual(['new context', 'old context']);
        expect(options.followUpInputRef.current).toBe('new draft\n\nsent words');
    });

    it('recovers a send that fails after navigating to another chat without a reload', async () => {
        let reject!: (error: Error) => void;
        sendSpy.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
        const options = makeOptions({ isActiveGeneration: true, draftKey: 'return-chat',
            followUpInputRef: { current: 'recover on return' }, restoreComposerAttachments: vi.fn(),
            getComposerAttachments: () => ({ files: [], paste: 'old paste', context: [] }) });
        const { result, rerender } = renderHook(
            ({ processId }) => useSendMessage({ ...options, processId }),
            { initialProps: { processId: PROCESS }, wrapper },
        );
        let send!: Promise<void>;
        act(() => { send = result.current.sendFollowUp(); });
        rerender({ processId: 'other-chat' });
        vi.mocked(options.setFollowUpInput).mockClear();
        await act(async () => { reject(new Error('offline')); await send; });
        expect(options.setFollowUpInput).not.toHaveBeenCalled();
        expect(options.restoreComposerAttachments).not.toHaveBeenCalled();
        expect(getDraft('return-chat')?.text).toBe('recover on return');
        expect(takePendingAttachments('return-chat')).toEqual([{ files: [], paste: 'old paste', context: [] }]);
        expect(takePendingAttachments('return-chat')).toEqual([]);
    });

    it('keeps an unconfirmed queued send visible, blocks repeat submission, and accepts late success once', async () => {
        vi.useFakeTimers();
        try {
            let resolve!: (value: unknown) => void;
            sendSpy.mockImplementation(() => new Promise(done => { resolve = done; }));
            const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'keep this text' } });
            const { result } = renderHook(() => useSendMessage(options), { wrapper });
            let send!: Promise<void>;
            act(() => { send = result.current.sendFollowUp(); });
            expect(result.current.pendingSend).toBeNull();
            expect(options.setFollowUpInput).toHaveBeenCalledWith('');
            options.followUpInputRef.current = 'keep this text';
            await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
            expect(result.current.pendingSend?.slow).toBe(true);
            await act(async () => { await result.current.sendFollowUp(); });
            expect(sendSpy).toHaveBeenCalledTimes(1);
            await expect(result.current.sendFollowUp(undefined, 'enqueue', { throwOnError: true }))
                .rejects.toThrow('still awaiting confirmation');
            await act(async () => { resolve({ delivery: 'queued' }); await send; });
            expect(result.current.pendingSend).toBeNull();
            expect(options.setFollowUpInput).toHaveBeenCalledWith('');
            expect(sendSpy).toHaveBeenCalledTimes(1);
            expect(options.lastFailedMessageRef.current).toBe('');
        } finally { vi.useRealTimers(); }
    });

    it('does not clear text restored by Stop before Send acknowledges it', async () => {
        let resolve!: (value: unknown) => void;
        sendSpy.mockImplementation(() => new Promise(done => { resolve = done; }));
        const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'keep me' } });
        const { result } = renderHook(() => useSendMessage(options), { wrapper });
        let send!: Promise<void>;
        act(() => { send = result.current.sendFollowUp(); });
        act(() => result.current.onQueuedMessagesRestored(['keep me']));
        vi.mocked(options.setFollowUpInput).mockClear();
        vi.mocked(options.clearImages).mockClear();
        await act(async () => { resolve({ delivery: 'queued' }); await send; });
        expect(options.setFollowUpInput).not.toHaveBeenCalledWith('');
        expect(options.clearImages).not.toHaveBeenCalled();
    });

    it('does not erase a newer draft after late success or failure', async () => {
        let resolve!: (value: unknown) => void;
        sendSpy.mockImplementation(() => new Promise(done => { resolve = done; }));
        const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'first' } });
        const { result } = renderHook(() => useSendMessage(options), { wrapper });
        let send!: Promise<void>;
        act(() => { send = result.current.sendFollowUp(); });
        vi.mocked(options.setFollowUpInput).mockClear();
        vi.mocked(options.clearImages).mockClear();
        options.followUpInputRef.current = 'new draft';
        await act(async () => { resolve({ delivery: 'queued' }); await send; });
        expect(options.setFollowUpInput).not.toHaveBeenCalled();
        expect(options.clearImages).not.toHaveBeenCalled();
        sendSpy.mockRejectedValueOnce(new Error('offline'));
        await act(async () => { await result.current.sendFollowUp(); });
        expect(options.followUpInputRef.current).toBe('new draft');
        expect(options.setFollowUpInput).toHaveBeenLastCalledWith('new draft');
        expect(options.setError).toHaveBeenLastCalledWith('offline');
        expect(result.current.pendingSend).toBeNull();
    });

    it('does not clear new attachments added while the send is unconfirmed', async () => {
        let resolve!: (value: unknown) => void;
        sendSpy.mockImplementation(() => new Promise(done => { resolve = done; }));
        const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'first' } });
        const { result, rerender } = renderHook(
            ({ images }) => useSendMessage({ ...options, images }),
            { initialProps: { images: [] as string[] }, wrapper },
        );
        let send!: Promise<void>;
        act(() => { send = result.current.sendFollowUp(); });
        vi.mocked(options.clearImages).mockClear();
        vi.mocked(options.setFollowUpInput).mockClear();
        rerender({ images: ['data:image/png;base64,new'] });
        await act(async () => { resolve({ delivery: 'queued' }); await send; });
        expect(options.clearImages).not.toHaveBeenCalled();
        expect(options.setFollowUpInput).not.toHaveBeenCalled();
    });

    it('keeps an idle send visible and applies its late acknowledgement only once', async () => {
        vi.useFakeTimers();
        try {
            let resolve!: (value: unknown) => void;
            sendSpy.mockImplementation(() => new Promise(done => { resolve = done; }));
            const options = makeOptions({ followUpInputRef: { current: 'start this reply' } });
            const { result } = renderHook(() => useSendMessage(options), { wrapper });
            let send!: Promise<void>;
            act(() => { send = result.current.sendFollowUp(undefined, 'enqueue', { waitForCompletion: false }); });
            await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
            expect(result.current.pendingSend).toMatchObject({ text: 'start this reply', slow: true });
            expect(options.setFollowUpInput).toHaveBeenCalledExactlyOnceWith('');
            await act(async () => { await result.current.sendFollowUp(); });
            expect(sendSpy).toHaveBeenCalledTimes(1);
            await act(async () => { resolve({}); await send; });
            expect(result.current.pendingSend).toBeNull();
            expect(options.setFollowUpInput).toHaveBeenCalledExactlyOnceWith('');
            expect(options.setTask).toHaveBeenCalledTimes(1);
        } finally { vi.useRealTimers(); }
    });
    it('clears immediately so typing after Enter starts a new draft and lets a different send through', async () => {
        const complete: Array<(value: unknown) => void> = [];
        sendSpy.mockImplementation(() => new Promise(resolve => complete.push(resolve)));
        const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'first message' } });
        const { result } = renderHook(() => useSendMessage(options), { wrapper });
        let first!: Promise<void>;
        act(() => { first = result.current.sendFollowUp(); });
        expect(options.followUpInputRef.current).toBe('');
        options.followUpInputRef.current += 'second message';
        let second!: Promise<void>;
        act(() => { second = result.current.sendFollowUp(); });
        expect(sendSpy.mock.calls.map(call => call[1].content)).toEqual(['first message', 'second message']);
        options.followUpInputRef.current = 'third draft';
        await act(async () => { complete[1]({ delivery: 'queued' }); await second; });
        await act(async () => { complete[0]({ delivery: 'queued' }); await first; });
        expect(options.followUpInputRef.current).toBe('third draft');
        expect(options.setFollowUpInput).toHaveBeenCalledTimes(2);
        expect(result.current.pendingSend).toBeNull();
    });

    it('appends a failed send after words typed since Enter', async () => {
        let reject!: (error: Error) => void;
        sendSpy.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
        const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'sent text' } });
        const { result } = renderHook(() => useSendMessage(options), { wrapper });
        let send!: Promise<void>;
        act(() => { send = result.current.sendFollowUp(); });
        options.followUpInputRef.current = 'new words';
        await act(async () => { reject(new Error('offline')); await send; });
        expect(options.followUpInputRef.current).toBe('new words\n\nsent text');
        expect(options.setFollowUpInput).toHaveBeenLastCalledWith('new words\n\nsent text');
    });

    it('shows no notice for a fast successful send', async () => {
        vi.useFakeTimers();
        try {
            const options = makeOptions({ isActiveGeneration: true, followUpInputRef: { current: 'fast' } });
            const { result } = renderHook(() => useSendMessage(options), { wrapper });
            await act(async () => { await result.current.sendFollowUp(); });
            await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
            expect(result.current.pendingSend).toBeNull();
        } finally { vi.useRealTimers(); }
    });

    it('reconciles an accepted HTTP boundary after output and a snapshot raced the response', async () => {
        const { state, setTurnsAndRef } = turnsHolder();
        state.turns = [{
            role: 'assistant', content: 'Before.\n\nAfter.', turnIndex: 1, streaming: true,
            timeline: [{ type: 'content', content: 'Before.\n\nAfter.', timestamp: '2026-01-01T00:00:00Z' }],
        }];
        sendSpy.mockImplementation(async (_process, request) => ({
            delivery: 'steered', turnIndex: 2,
            boundary: { steeringId: request.optimisticId, contentOffset: 9, timelineIndex: 1, timestamp: '2026-01-01T00:00:01Z' },
            userTurn: { role: 'user', content: 'steer me', turnIndex: 2, timestamp: '2026-01-01T00:00:01Z' },
        }));
        const { result } = renderHook(
            () => useSendMessage(makeOptions({ isActiveGeneration: true, setTurnsAndRef })), { wrapper },
        );
        await act(async () => { await result.current.sendFollowUp('steer me', 'immediate'); });

        expect(state.turns).toHaveLength(2);
        expect(projectSteeringSections(state.turns).map(section => section.turn.content))
            .toEqual(['Before.\n\n', 'steer me', 'After.']);
    });

    it('does not apply an old owner response after switching workspaces', async () => {
        let resolve!: (response: unknown) => void;
        sendSpy.mockImplementation(() => new Promise(done => { resolve = done; }));
        const { setTurnsAndRef } = turnsHolder();
        const { result, rerender } = renderHook(
            ({ workspaceId }) => useSendMessage(makeOptions({ workspaceId, isActiveGeneration: true, setTurnsAndRef })),
            { initialProps: { workspaceId: WORKSPACE }, wrapper },
        );
        let send!: Promise<void>;
        act(() => { send = result.current.sendFollowUp('steer me', 'immediate'); });
        const optimisticId = sendSpy.mock.calls[0][1].optimisticId;
        rerender({ workspaceId: 'ws-other' });
        setTurnsAndRef.mockClear();
        await act(async () => {
            resolve({
                delivery: 'steered', turnIndex: 2,
                boundary: { steeringId: optimisticId, contentOffset: 0, timelineIndex: 0, timestamp: '2026-01-01T00:00:01Z' },
            });
            await send;
        });
        expect(setTurnsAndRef).not.toHaveBeenCalled();
    });

    it('removes the optimistic turn and shows a notice when the server queued the steer', async () => {
        sendSpy.mockResolvedValue({ processId: PROCESS, turnIndex: -1, delivery: 'queued' });
        const { state, setTurnsAndRef } = turnsHolder();
        const notify = vi.fn();
        const { result } = renderHook(
            () => useSendMessage(makeOptions({ isActiveGeneration: true, setTurnsAndRef, notify })),
            { wrapper },
        );

        await act(async () => { await result.current.sendFollowUp('steer me', 'immediate'); });

        const request = sendSpy.mock.calls[0][1];
        expect(request).toMatchObject({ deliveryMode: 'immediate', optimisticId: expect.any(String) });
        // No duplicate: the queued entry (from pending-message-added) is the only copy.
        expect(state.turns).toEqual([]);
        expect(notify).toHaveBeenCalledWith("Couldn't steer — queued for after this turn.", 'info');
    });

    it('keeps one user turn labelled steered when the server steered it', async () => {
        sendSpy.mockResolvedValue({ processId: PROCESS, turnIndex: 2, delivery: 'steered' });
        const { state, setTurnsAndRef } = turnsHolder();
        const notify = vi.fn();
        const { result } = renderHook(
            () => useSendMessage(makeOptions({ isActiveGeneration: true, setTurnsAndRef, notify })),
            { wrapper },
        );

        await act(async () => { await result.current.sendFollowUp('steer me', 'immediate'); });

        expect(state.turns).toHaveLength(1);
        expect(state.turns[0]).toMatchObject({ role: 'user', content: 'steer me', steered: true });
        expect(state.turns[0].optimisticId).toBe(sendSpy.mock.calls[0][1].optimisticId);
        expect(notify).not.toHaveBeenCalled();
    });

    it('adds no optimistic turn when queueing with Enter while running', async () => {
        sendSpy.mockResolvedValue({ processId: PROCESS, turnIndex: -1, delivery: 'queued' });
        const { state, setTurnsAndRef } = turnsHolder();
        const notify = vi.fn();
        const { result } = renderHook(
            () => useSendMessage(makeOptions({ isActiveGeneration: true, setTurnsAndRef, notify })),
            { wrapper },
        );

        await act(async () => { await result.current.sendFollowUp('later', 'enqueue'); });

        expect(sendSpy.mock.calls[0][1]).toMatchObject({ deliveryMode: 'enqueue' });
        expect(sendSpy.mock.calls[0][1].optimisticId).toBeUndefined();
        expect(state.turns).toEqual([]);
        expect(notify).not.toHaveBeenCalled();
    });

    it('drops the optimistic steer turn when the send fails', async () => {
        sendSpy.mockRejectedValue(new Error('offline'));
        const { state, setTurnsAndRef } = turnsHolder();
        const { result } = renderHook(
            () => useSendMessage(makeOptions({ isActiveGeneration: true, setTurnsAndRef })),
            { wrapper },
        );

        await act(async () => { await result.current.sendFollowUp('steer me', 'immediate'); });

        expect(state.turns).toEqual([]);
    });

    it('reuses the idempotency key only for the same request after a failure', async () => {
        const keyOf = (call: number) => (sendSpy.mock.calls[call][2] as { idempotencyKey?: string }).idempotencyKey;
        sendSpy.mockReset();
        sendSpy.mockRejectedValueOnce(new Error('google.protobuf.Value must have a value')).mockResolvedValue({});
        const { result } = renderHook(() => useSendMessage(makeOptions({ isActiveGeneration: true })), { wrapper });

        await act(async () => { await result.current.sendFollowUp('steer me', 'immediate'); });
        await act(async () => { await result.current.sendFollowUp('steer me', 'immediate'); });
        await act(async () => { await result.current.sendFollowUp('steer me', 'immediate'); });

        expect(keyOf(0)).toBeTruthy();
        expect(keyOf(1)).toBe(keyOf(0));
        expect(keyOf(2)).not.toBe(keyOf(0));
    });

    it('gives a retry with a changed request a new key', async () => {
        const keyOf = (call: number) => (sendSpy.mock.calls[call][2] as { idempotencyKey?: string }).idempotencyKey;
        sendSpy.mockReset();
        sendSpy.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
        const { result, rerender } = renderHook(
            ({ images }: { images: string[] }) => useSendMessage(makeOptions({ isActiveGeneration: true, images })),
            { initialProps: { images: [] as string[] }, wrapper },
        );

        await act(async () => { await result.current.sendFollowUp('look', 'immediate'); });
        rerender({ images: ['data:image/png;base64,AAAA'] });
        await act(async () => { await result.current.sendFollowUp('look', 'immediate'); });

        expect(keyOf(1)).not.toBe(keyOf(0));
    });
});
