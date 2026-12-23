import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ConnectEventsOptions } from '../../../src/react/api/coc-client';

vi.mock('../../../src/react/api/cocClient', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/api/cocClient')>(),
    getCocClientFor: (baseUrl: string) => ({
        events: { connect: (options: ConnectEventsOptions) => {
            const close = vi.fn();
            connections.push({ baseUrl, options, close });
            return { close };
        } },
    }),
}));

vi.mock('../../../src/react/contexts/AppContext', () => ({
    AppProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../../src/react/contexts/QueueContext', () => ({
    QueueProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../../src/react/contexts/ReposContext', () => ({
    ReposProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../../src/react/contexts/useQueueBootstrap', () => ({
    useQueueBootstrap: () => bootstrapQueue,
}));
vi.mock('../../../src/react/layout/ThemeProvider', () => ({
    ThemeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../../src/react/contexts/ToastContext', () => ({
    ToastProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../../src/react/contexts/ChatPreferencesContext', () => ({
    ChatPreferencesProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../../../src/react/ui', () => ({
    ToastContainer: () => null,
    useToast: () => ({ toasts: [], addToast: vi.fn(), removeToast: vi.fn() }),
}));
vi.mock('../../../src/react/features/chat/hooks/usePopOutChannel', () => ({
    usePopOutChannel: () => ({ postMessage }),
}));
vi.mock('../../../src/react/utils/config', () => ({
    getHostname: () => '',
}));
vi.mock('../../../src/react/features/chat/ChatDetail', () => ({
    ChatDetail: ({ workspaceId, sourceSelectionId, sourceBaseUrl, isPopOut }: {
        workspaceId?: string;
        sourceSelectionId?: string;
        sourceBaseUrl?: string;
        isPopOut?: boolean;
    }) => <div data-testid="chat-owner" data-workspace={workspaceId}
        data-destination={sourceSelectionId} data-endpoint={sourceBaseUrl}
        data-popout={String(isPopOut)} />,
}));

const { bootstrapQueue, postMessage, connections } = vi.hoisted(() => ({
    bootstrapQueue: vi.fn().mockResolvedValue(undefined),
    postMessage: vi.fn(),
    connections: [] as Array<{ baseUrl: string; options: ConnectEventsOptions; close: ReturnType<typeof vi.fn> }>,
}));
import { PopOutChatShell } from '../../../src/react/layout/PopOutChatShell';
import { lookupCloneBaseUrl, registerCloneBaseUrls } from '../../../src/react/repos/cloneRegistry';

function setOwner(owner: string, endpoint?: string) {
    const params = new URLSearchParams({ workspace: 'ws-1', sourceSelectionId: owner });
    if (endpoint) params.set('cloneBaseUrl', endpoint);
    window.history.replaceState(null, '', `/?${params}#popout/activity/task-1`);
}

beforeEach(() => {
    registerCloneBaseUrls([]);
    vi.clearAllMocks();
    connections.length = 0;
});

describe('PopOutChatShell selection ownership', () => {
    it('recovers in the same window after a malformed chat link', () => {
        window.history.replaceState(null, '', '/?workspace=ws-1#popout/activity/%ZZ');
        render(<PopOutChatShell />);
        expect(screen.getByText("This link isn't valid")).toBeTruthy();
        act(() => {
            window.history.replaceState(null, '', '/?workspace=ws-1#popout/activity/100%25');
            window.dispatchEvent(new HashChangeEvent('hashchange'));
        });
        expect(screen.queryByText("This link isn't valid")).toBeNull();
        expect(screen.getByTestId('chat-owner')).toBeTruthy();
    });
    const owners: Array<[string, string?]> = [
        ['ws-1', undefined],
        ['remote:server-a:ws-1', 'https://clone-a.example.test'],
        ['remote:server-b:ws-1', 'https://clone-b.example.test'],
    ];
    it.each(owners)('passes explicit route owner %s to its standalone composer', (owner, endpoint) => {
        setOwner(owner, endpoint);
        render(<PopOutChatShell />);
        const chat = screen.getByTestId('chat-owner');
        expect(chat.getAttribute('data-workspace')).toBe('ws-1');
        expect(chat.getAttribute('data-destination')).toBe(owner);
        expect(chat.getAttribute('data-endpoint')).toBe(endpoint ?? null);
        expect(chat.getAttribute('data-popout')).toBe('true');
        if (endpoint) expect(lookupCloneBaseUrl(owner)).toBe(endpoint);
        expect(bootstrapQueue).toHaveBeenCalledOnce();
        // Its views follow the owner over EventService.Watch; the window opens no /ws socket.
        expect(connections).toEqual([]);
    });

    it('replaces the explicit owner when the window route changes', () => {
        setOwner('remote:server-a:ws-1', 'https://clone-a.example.test');
        const view = render(<PopOutChatShell />);
        setOwner('remote:server-b:ws-1', 'https://clone-b.example.test');
        view.rerender(<PopOutChatShell />);
        const chat = screen.getByTestId('chat-owner');
        expect(chat.getAttribute('data-destination')).toBe('remote:server-b:ws-1');
        expect(chat.getAttribute('data-endpoint')).toBe('https://clone-b.example.test');
        expect(lookupCloneBaseUrl('remote:server-b:ws-1')).toBe('https://clone-b.example.test');
        expect(lookupCloneBaseUrl('remote:server-a:ws-1')).toBeUndefined();
    });
});
