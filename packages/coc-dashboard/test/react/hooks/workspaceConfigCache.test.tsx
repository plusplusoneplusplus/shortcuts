/**
 * Integration tests for AC-01 / AC-05 (workspace half): the `llm-tools-config`
 * consumers — LlmToolsPanel (settings) and useConversationRetrievalCapability
 * (per-conversation chat check) — read through the shared staticConfigCache
 * keyed by workspace.
 *
 * Verifies that:
 *  - a warm second open of an already-seen workspace issues NO network call and
 *    paints without a loading/null flash (AC-01),
 *  - a not-yet-seen workspace fetches exactly once and populates the cache,
 *  - both consumers share the per-workspace key (one call total), and
 *  - a settings mutation (the LlmToolsPanel toggle) invalidates the key so the
 *    next read refetches (AC-05).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, renderHook, screen, waitFor, act, fireEvent } from '@testing-library/react';
import React from 'react';

const mocks = vi.hoisted(() => {
    const preferences = {
        list: vi.fn(),
        update: vi.fn(),
    };
    const remotePreferences = {
        list: vi.fn(),
        update: vi.fn(),
    };
    return {
        addToast: vi.fn(),
        preferences,
        remotePreferences,
        baseUrl: undefined as string | undefined,
    };
});

vi.mock('../../../src/react/api/cocClient', () => ({
    getSpaCocClient: () => client,
}));

vi.mock('../../../src/react/repos/cloneRouting', () => ({
    useCocClient: () => mocks.baseUrl ? remoteClient : client,
    useCloneBaseUrl: () => mocks.baseUrl,
}));

vi.mock('../../../src/react/contexts/ToastContext', () => ({
    useGlobalToast: () => ({ addToast: mocks.addToast }),
}));

import { llmToolsOptions } from '../../helpers/rpc-fetch';
import { LlmToolsPanel } from '../../../src/react/features/repo-settings/LlmToolsPanel';
import { useConversationRetrievalCapability } from '../../../src/react/features/chat/sessionContextDrop';
import {
    _clearConfigCache,
    peekConfig,
    configCacheKey,
} from '../../../src/react/api/staticConfigCache';

const GET_CONVO_TOOL = { name: 'get_conversation', llmTool: { label: 'Get Conversation', enabledByDefault: true } };

// ExtensionService LLM tool calls, answered by the local and remote fakes.
const client = { options: llmToolsOptions(ws => mocks.preferences.list(ws), (ws, lists) => mocks.preferences.update(ws, lists)) };
const remoteClient = { options: llmToolsOptions(ws => mocks.remotePreferences.list(ws), (ws, lists) => mocks.remotePreferences.update(ws, lists)) };

/** Config in which conversation retrieval is fully available. */
function availableConfig(disabled: string[] = []) {
    return { extensions: [GET_CONVO_TOOL], llmToolPolicy: { disabled }, conversationRetrievalAvailable: true };
}

beforeEach(() => {
    _clearConfigCache();
    mocks.baseUrl = undefined;
    mocks.preferences.list.mockReset();
    mocks.preferences.update.mockReset();
    mocks.remotePreferences.list.mockReset();
    mocks.remotePreferences.update.mockReset();
    mocks.addToast.mockReset();
});
afterEach(() => { vi.clearAllMocks(); });

describe('llm-tools-config consumers share the per-workspace static-config cache (AC-01)', () => {
    it('LlmToolsPanel fetches once per workspace and serves a warm reopen from cache', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());

        const first = render(<LlmToolsPanel workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
        first.unmount();

        // Warm reopen: panel paints immediately (no loading flash) and no 2nd fetch.
        const second = render(<LlmToolsPanel workspaceId="ws-1" />);
        expect(screen.getByTestId('llm-tools-panel')).toBeTruthy();
        expect(screen.queryByTestId('llm-tools-loading')).toBeNull();
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
        second.unmount();
    });

    it('useConversationRetrievalCapability serves a warm reopen synchronously from cache', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());

        const first = renderHook(() => useConversationRetrievalCapability('ws-2', true));
        await waitFor(() => expect(first.result.current).toBe(true));
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
        first.unmount();

        // Seeded from cache on the very first render — no transient null flash.
        const second = renderHook(() => useConversationRetrievalCapability('ws-2', true));
        expect(second.result.current).toBe(true);
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
    });

    it('useConversationRetrievalCapability reads nothing while disabled, then once when enabled', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());

        const hook = renderHook(({ enabled }) => useConversationRetrievalCapability('sandbox-ws', enabled), { initialProps: { enabled: false } });
        await act(async () => {});
        expect(hook.result.current).toBe(false);
        expect(mocks.preferences.list).not.toHaveBeenCalled();

        hook.rerender({ enabled: true });
        await waitFor(() => expect(hook.result.current).toBe(true));
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
    });

    it('LlmToolsPanel and useConversationRetrievalCapability share the per-workspace key', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());

        const panel = render(<LlmToolsPanel workspaceId="ws-3" />);
        await waitFor(() => expect(screen.getByTestId('llm-tools-panel')).toBeTruthy());
        panel.unmount();

        const hook = renderHook(() => useConversationRetrievalCapability('ws-3', true));
        await waitFor(() => expect(hook.result.current).toBe(true));
        // Shared cache → a single network call total across both consumers.
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
    });

    it('useConversationRetrievalCapability fetches a not-yet-seen workspace exactly once', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());

        const a = renderHook(() => useConversationRetrievalCapability('ws-a', true));
        await waitFor(() => expect(a.result.current).not.toBeNull());
        a.unmount();
        const callsAfterA = mocks.preferences.list.mock.calls.length;

        const b = renderHook(() => useConversationRetrievalCapability('ws-b', true));
        await waitFor(() => expect(b.result.current).not.toBeNull());
        expect(mocks.preferences.list).toHaveBeenCalledWith('ws-b');
        expect(mocks.preferences.list.mock.calls.length).toBe(callsAfterA + 1);
    });

    it('useConversationRetrievalCapability returns false without fetching when disabled', async () => {
        const { result } = renderHook(() => useConversationRetrievalCapability('ws-off', false));
        expect(result.current).toBe(false);
        expect(mocks.preferences.list).not.toHaveBeenCalled();
    });

    it('shares the remote cache without reusing the same workspace ID from the local server', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());
        mocks.remotePreferences.list.mockResolvedValue(availableConfig(['get_conversation']));

        const local = renderHook(() => useConversationRetrievalCapability('ws-shared', true));
        await waitFor(() => expect(local.result.current).toBe(true));
        local.unmount();

        mocks.baseUrl = 'https://clone.example';
        const panel = render(<LlmToolsPanel workspaceId="ws-shared" />);
        await waitFor(() => expect(screen.getByTestId('llm-tool-toggle-get_conversation')).not.toBeChecked());
        panel.unmount();

        const remote = renderHook(() => useConversationRetrievalCapability('ws-shared', true));
        expect(remote.result.current).toBe(false);
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
        expect(mocks.remotePreferences.list).toHaveBeenCalledTimes(1);
    });
});

describe('the LlmToolsPanel toggle invalidates the per-workspace cache (AC-05)', () => {
    it('drops the workspace key on save so the next read refetches', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());
        mocks.preferences.update.mockResolvedValue(availableConfig(['get_conversation']));

        const panel = render(<LlmToolsPanel workspaceId="ws-5" />);
        await waitFor(() => expect(screen.getByTestId('llm-tool-toggle-get_conversation')).toBeTruthy());
        // Cache is warm after the initial load.
        expect(peekConfig(configCacheKey.llmToolsConfig('ws-5'))).toBeDefined();

        await act(async () => {
            fireEvent.click(screen.getByTestId('llm-tool-toggle-get_conversation'));
        });

        // Mutation dropped the cached key.
        await waitFor(() => expect(peekConfig(configCacheKey.llmToolsConfig('ws-5'))).toBeUndefined());
        panel.unmount();

        // The next reader refetches instead of serving the stale value (2 GETs total).
        const hook = renderHook(() => useConversationRetrievalCapability('ws-5', true));
        await waitFor(() => expect(hook.result.current).not.toBeNull());
        expect(mocks.preferences.list).toHaveBeenCalledTimes(2);
    });

    it('invalidates only the remote owner and refetches its changed retrieval capability', async () => {
        mocks.preferences.list.mockResolvedValue(availableConfig());
        mocks.remotePreferences.list.mockResolvedValue(availableConfig());
        mocks.remotePreferences.update.mockResolvedValue(availableConfig(['get_conversation']));

        const local = renderHook(() => useConversationRetrievalCapability('ws-shared', true));
        await waitFor(() => expect(local.result.current).toBe(true));
        local.unmount();

        mocks.baseUrl = 'https://clone.example';
        const panel = render(<LlmToolsPanel workspaceId="ws-shared" />);
        await waitFor(() => expect(screen.getByTestId('llm-tool-toggle-get_conversation')).toBeChecked());
        await act(async () => {
            fireEvent.click(screen.getByTestId('llm-tool-toggle-get_conversation'));
        });
        expect(peekConfig(configCacheKey.llmToolsConfig('ws-shared', mocks.baseUrl))).toBeUndefined();
        expect(peekConfig<{ llmToolPolicy?: { disabled: string[] } }>(configCacheKey.llmToolsConfig('ws-shared'))?.llmToolPolicy?.disabled ?? []).toEqual([]);
        panel.unmount();

        mocks.remotePreferences.list.mockResolvedValue(availableConfig(['get_conversation']));
        const remote = renderHook(() => useConversationRetrievalCapability('ws-shared', true));
        await waitFor(() => expect(remote.result.current).toBe(false));
        expect(mocks.remotePreferences.update).toHaveBeenCalledWith('ws-shared', {
            disabled: ['get_conversation'],
        });
        expect(mocks.remotePreferences.list).toHaveBeenCalledTimes(2);
        expect(mocks.preferences.list).toHaveBeenCalledTimes(1);
    });
});
