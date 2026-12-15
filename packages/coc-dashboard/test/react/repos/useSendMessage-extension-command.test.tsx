/**
 * Copilot extension slash commands in useSendMessage: `/name args` that no
 * meta-command or skill claims is offered to the chat's extensions first and is
 * sent as a normal message only when none registers it.
 */
/* @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { renderHook, act } from '@testing-library/react';

// Hoisted spies referenced by the cloneRegistry mock.
const { compactSpy, sendSpy, commandSpy, getClientSpy } = vi.hoisted(() => {
    const compactSpy = vi.fn();
    const sendSpy = vi.fn().mockResolvedValue({});
    const commandSpy = vi.fn();
    // Extension commands go over ChatService.RunCommand (read lazily: imports load after this block).
    const getClientSpy = vi.fn((_ws: string | null | undefined) => ({
        processes: { compact: compactSpy, sendMessage: sendSpy },
        get options() { return commandOptions(); },
    }));
    return { compactSpy, sendSpy, commandSpy, getClientSpy };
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
import { rpcError, rpcFetch } from '../../helpers/rpc-fetch';

function commandOptions() {
    return { baseUrl: '', apiBasePath: '/api', fetch: rpcFetch({ 'ChatService/RunCommand': req => commandSpy(req) }) };
}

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
        notifyCompact: vi.fn(),
        ...overrides,
    };
}

function wrapper({ children }: { children: React.ReactNode }) {
    return <ChatPreferencesProvider workspaceId={WORKSPACE}>{children}</ChatPreferencesProvider>;
}

beforeEach(() => {
    compactSpy.mockReset();
    commandSpy.mockReset();
    sendSpy.mockReset().mockResolvedValue({});
    getClientSpy.mockClear();
    (globalThis as any).EventSource = undefined;
});

describe('useSendMessage — Copilot extension commands', () => {
    it('runs a registered command instead of sending a message and clears the composer', async () => {
        commandSpy.mockResolvedValue({ handled: true });
        const setFollowUpInput = vi.fn();
        const setTurnsAndRef = vi.fn();
        const { result } = renderHook(() => useSendMessage(makeOptions({ setFollowUpInput, setTurnsAndRef })), { wrapper });
        await act(async () => { await result.current.sendFollowUp('/deploy  staging now '); });
        expect(commandSpy).toHaveBeenCalledWith({ chatId: PROCESS, name: 'deploy', args: 'staging now' });
        expect(sendSpy).not.toHaveBeenCalled();
        expect(setTurnsAndRef).not.toHaveBeenCalled();
        expect(setFollowUpInput).toHaveBeenCalledWith('');
    });

    it('sends the text as a message when no extension registers the command', async () => {
        commandSpy.mockResolvedValue({ handled: false });
        const { result } = renderHook(() => useSendMessage(makeOptions()), { wrapper });
        await act(async () => { await result.current.sendFollowUp('/unknown thing'); });
        expect(commandSpy).toHaveBeenCalledTimes(1);
        expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it.each(['not_found', 'unimplemented'])('sends the text when the server answers %s', async code => {
        commandSpy.mockRejectedValue(rpcError(code, 'Not found'));
        const { result } = renderHook(() => useSendMessage(makeOptions()), { wrapper });
        await act(async () => { await result.current.sendFollowUp('/unknown'); });
        expect(sendSpy).toHaveBeenCalledTimes(1);
    });

    it('shows a failing command and keeps the draft', async () => {
        commandSpy.mockRejectedValue(new Error('command broke'));
        const setError = vi.fn();
        const setFollowUpInput = vi.fn();
        const { result } = renderHook(() => useSendMessage(makeOptions({ setError, setFollowUpInput })), { wrapper });
        await act(async () => { await result.current.sendFollowUp('/boom'); });
        expect(setError).toHaveBeenCalledWith(expect.stringContaining('command broke'));
        expect(sendSpy).not.toHaveBeenCalled();
        expect(setFollowUpInput).not.toHaveBeenCalledWith('');
    });

    it('leaves meta-commands, plain text and mid-sentence slashes alone', async () => {
        compactSpy.mockResolvedValue({ success: true, tokensRemoved: 1, messagesRemoved: 1 });
        const { result } = renderHook(() => useSendMessage(makeOptions()), { wrapper });
        await act(async () => { await result.current.sendFollowUp('/compact'); });
        await act(async () => { await result.current.sendFollowUp('use /tmp for this'); });
        expect(commandSpy).not.toHaveBeenCalled();
    });
});
