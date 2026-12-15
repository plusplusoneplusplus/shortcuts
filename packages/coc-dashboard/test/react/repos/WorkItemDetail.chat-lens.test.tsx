import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

const { configMocks, breakpointState, chatFrameProps, resizeMocks } = vi.hoisted(() => ({
    configMocks: {
        isCommitChatLensEnabled: vi.fn(() => true),
    },
    breakpointState: {
        current: { isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' },
    },
    chatFrameProps: {
        last: null as any,
    },
    resizeMocks: {
        calls: [] as any[],
        width: 432,
        handleMouseDown: vi.fn(),
        handleTouchStart: vi.fn(),
        resetWidth: vi.fn(),
    },
}));

const mockGet = vi.fn();
const mockUpdate = vi.fn();
const mockUpdateStatus = vi.fn();
const mockPin = vi.fn();
const mockArchive = vi.fn();
const mockDelete = vi.fn();

vi.mock('../../../src/react/api/cocClient', () => {
    const client = () => ({
        workItems: {
            get: (...args: any[]) => mockGet(...args),
            getForOrigin: (...args: any[]) => mockGet(...args),
            update: (...args: any[]) => mockUpdate(...args),
            updateForOrigin: (...args: any[]) => mockUpdate(...args),
            updateStatus: (...args: any[]) => mockUpdateStatus(...args),
            updateStatusForOrigin: (...args: any[]) => mockUpdateStatus(...args),
            pin: (...args: any[]) => mockPin(...args),
            pinForOrigin: (...args: any[]) => mockPin(...args),
            archive: (...args: any[]) => mockArchive(...args),
            archiveForOrigin: (...args: any[]) => mockArchive(...args),
            delete: (...args: any[]) => mockDelete(...args),
            deleteForOrigin: (...args: any[]) => mockDelete(...args),
        },
    });
    return { getSpaCocClient: client, getCocClientFor: client };
});

vi.mock('../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => breakpointState.current,
}));

vi.mock('../../../src/react/hooks/ui/useResizablePanel', () => ({
    useResizablePanel: (options: any) => {
        resizeMocks.calls.push(options);
        return {
            width: resizeMocks.width,
            isDragging: false,
            handleMouseDown: resizeMocks.handleMouseDown,
            handleTouchStart: resizeMocks.handleTouchStart,
            resetWidth: resizeMocks.resetWidth,
        };
    },
}));

vi.mock('../../../src/react/utils/config', () => ({
    DASHBOARD_CONFIG_UPDATED_EVENT: 'coc-dashboard-config-updated',
    isWorkItemsHierarchyEnabled: () => false,
    isWorkItemsAiAuthoringEnabled: () => false,
    isWorkItemsWorkflowEnabled: () => false,
    isCommitChatLensEnabled: configMocks.isCommitChatLensEnabled,
    getCommitChatLensDormantMode: () => 'ghost' as const,
}));

const mockDispatch = vi.fn();
vi.mock('../../../src/react/contexts/WorkItemContext', () => ({
    useWorkItems: () => ({ state: { workItemsByRepo: {} }, dispatch: mockDispatch }),
}));

vi.mock('../../../src/react/hooks/useApi', () => ({
    fetchApi: vi.fn(async () => ({ comments: [] })),
}));

vi.mock('../../../src/react/features/git/hooks/useCommitCommentTotals', () => ({
    useCommitCommentTotals: () => new Map(),
}));

vi.mock('../../../src/react/features/work-items/WorkItemPlanSection', () => ({
    WorkItemPlanSection: () => null,
    PLAN_MODE_OPTIONS: Object.freeze([{ value: 'preview', label: 'Preview' }]),
}));

vi.mock('../../../src/react/features/work-items/WorkItemDescriptionEditor', () => ({
    WorkItemDescriptionEditor: ({ value, onChange }: any) => (
        <textarea data-testid="wi-description-editor" value={value} onChange={e => onChange(e.target.value)} />
    ),
    DESCRIPTION_MODE_OPTIONS: Object.freeze([{ value: 'source', label: 'Source' }]),
}));

vi.mock('../../../src/react/ui/ModeToggleToolbar', () => ({
    ModeToggleToolbar: () => null,
}));

vi.mock('../../../src/react/features/work-items/WorkItemExecuteDialog', () => ({
    WorkItemExecuteDialog: () => null,
}));

vi.mock('../../../src/react/features/work-items/WorkItemAiComposer', () => ({
    WorkItemAiComposer: () => null,
}));

vi.mock('../../../src/react/features/work-items/WorkItemParentPicker', () => ({
    WorkItemParentPicker: () => null,
}));

vi.mock('../../../src/react/features/work-items/WorkItemGitHubMirrorBadge', () => ({
    WorkItemRemoteMirrorBadge: () => null,
}));

vi.mock('../../../src/react/features/work-items/WorkItemChatPlacementFrame', () => ({
    WorkItemChatPlacementFrame: (props: any) => {
        chatFrameProps.last = props;
        return (
            <div
                data-testid={`work-item-chat-${props.presentation}`}
                data-workspace-id={props.workspaceId}
                data-work-item-id={props.workItemId}
                data-title={props.title}
                data-unsaved={props.hasUnsavedChanges ? 'true' : 'false'}
                data-minimized={props.isMinimized ? 'true' : 'false'}
            >
                <button type="button" data-testid="mock-chat-minimize" onClick={props.onMinimize}>minimize</button>
                <button type="button" data-testid="mock-chat-restore" onClick={props.onRestore}>restore</button>
                <button type="button" data-testid="mock-chat-pin" onClick={props.onPin}>pin</button>
                <button type="button" data-testid="mock-chat-unpin" onClick={props.onUnpin}>unpin</button>
                <button type="button" data-testid="mock-chat-close" onClick={props.onClose}>close</button>
            </div>
        );
    },
}));

vi.mock('../../../src/react/features/work-items/WorkItemChatPanel', () => ({
    WorkItemChatPanel: (props: any) => (
        <div
            data-testid="work-item-chat-panel-fallback"
            data-workspace-id={props.workspaceId}
            data-work-item-id={props.workItemId}
            data-unsaved={props.hasUnsavedChanges ? 'true' : 'false'}
        />
    ),
}));

import { registerCloneBaseUrls, resetCloneRegistryForTests } from '../../../src/react/repos/cloneRegistry';
import { buildRemoteCloneKey } from '../../../src/react/repos/cloneIdentity';
import { WorkItemDetail } from '../../../src/react/features/work-items/WorkItemDetail';
import {
    getReviewChatMinimizedStorageKey,
    getReviewChatOpenStorageKey,
    getReviewChatPlacementStorageKey,
} from '../../../src/react/features/git/commits/commitChatPlacement';

const baseItem = {
    id: 'wi-1',
    workItemNumber: 7,
    title: 'Saved title one',
    description: 'Saved description',
    status: 'planning',
    type: 'bug',
    priority: 'normal',
    tags: [],
    createdAt: '2026-06-08T00:00:00.000Z',
    updatedAt: '2026-06-08T00:00:00.000Z',
};

function makeItem(id: string, title: string, workItemNumber: number) {
    return {
        ...baseItem,
        id,
        title,
        workItemNumber,
    };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
        resolve = res;
    });
    return { promise, resolve };
}

describe('WorkItemDetail Work Item chat lens', () => {
    let itemsById: Map<string, ReturnType<typeof makeItem>>;

    beforeEach(() => {
        vi.clearAllMocks();
        localStorage.clear();
        configMocks.isCommitChatLensEnabled.mockReturnValue(true);
        breakpointState.current = { isMobile: false, isTablet: false, isDesktop: true, breakpoint: 'desktop' };
        chatFrameProps.last = null;
        resizeMocks.calls = [];
        resizeMocks.width = 432;
        itemsById = new Map([
            ['wi-1', makeItem('wi-1', 'Saved title one', 7)],
            ['wi-2', makeItem('wi-2', 'Saved title two', 8)],
        ]);
        mockGet.mockImplementation(async (_workspaceId: string, workItemId: string) => {
            return itemsById.get(workItemId) ?? makeItem(workItemId, 'Saved title one', 7);
        });
        mockUpdate.mockImplementation(async (_workspaceId: string, workItemId: string, updates: any) => {
            const updated = {
                ...(itemsById.get(workItemId) ?? makeItem(workItemId, 'Saved title one', 7)),
                ...updates,
            };
            itemsById.set(workItemId, updated);
            return updated;
        });
    });

    afterEach(() => {
        cleanup();
        localStorage.clear();
    });

    it('links the session of a repo on a connected server with its selection id', async () => {
        const key = buildRemoteCloneKey('box', 'ws-1');
        registerCloneBaseUrls([{ workspaceId: 'ws-1', baseUrl: 'http://remote.test', serverId: 'box', cloneKey: key }]);
        try {
            itemsById.set('wi-1', { ...makeItem('wi-1', 'Saved title one', 7), status: 'aiDone', processId: 'queue_p1', executionHistory: [{ id: 'e1' }] } as any);
            render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);
            const link = await screen.findByText('View session →');
            expect(link.getAttribute('href')).toBe(`#repos/${encodeURIComponent(key)}/chats/queue_p1`);
        } finally {
            resetCloneRegistryForTests();
        }
    });

    it('opens Ask AI as a Work Item-scoped lens and warns when edits are unsaved', async () => {
        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        const title = await screen.findByTestId('wi-title-input');
        fireEvent.change(title, { target: { value: 'Unsaved title' } });
        fireEvent.click(screen.getByTestId('work-item-ask-ai-btn'));

        const target = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-1' };
        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens')).toBeTruthy());
        expect(localStorage.getItem(getReviewChatOpenStorageKey(target))).toBe('true');
        expect(screen.getByTestId('work-item-chat-lens').getAttribute('data-work-item-id')).toBe('wi-1');
        expect(screen.getByTestId('work-item-chat-lens').getAttribute('data-title')).toBe('Saved title one');
        // `hasUnsavedChanges` reaches the lens a render-tick after the title edit,
        // so poll for it rather than reading synchronously (mirrors the post-save
        // assertion below). A bare read flakes under CI load (stale 'false').
        await waitFor(() =>
            expect(screen.getByTestId('work-item-chat-lens').getAttribute('data-unsaved')).toBe('true'),
        );

        fireEvent.click(screen.getByTestId('wi-save-btn'));

        await waitFor(() => {
            expect(screen.getByTestId('work-item-chat-lens').getAttribute('data-unsaved')).toBe('false');
        });
    });

    it('scopes open, minimized, pinned, and selection state by workspace and Work Item', async () => {
        const { rerender } = render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        await screen.findByTestId('work-item-ask-ai-btn');
        fireEvent.click(screen.getByTestId('work-item-ask-ai-btn'));

        const targetOne = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-1' };
        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens').getAttribute('data-work-item-id')).toBe('wi-1'));

        fireEvent.click(screen.getByTestId('mock-chat-minimize'));
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetOne))).toBe('true');
        expect(screen.getByTestId('work-item-chat-lens').getAttribute('data-minimized')).toBe('true');

        fireEvent.click(screen.getByTestId('mock-chat-pin'));
        expect(localStorage.getItem(getReviewChatPlacementStorageKey(targetOne))).toBe('side-panel');
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetOne))).toBeNull();
        expect(screen.getByTestId('work-item-chat-side-panel').getAttribute('data-work-item-id')).toBe('wi-1');

        fireEvent.click(screen.getByTestId('mock-chat-unpin'));
        expect(localStorage.getItem(getReviewChatPlacementStorageKey(targetOne))).toBeNull();
        expect(screen.getByTestId('work-item-chat-lens')).toBeTruthy();

        rerender(<WorkItemDetail workItemId="wi-2" workspaceId="ws-1" onBack={vi.fn()} />);

        await waitFor(() => expect(screen.queryByTestId('work-item-chat-lens')).toBeNull());
        expect(localStorage.getItem(getReviewChatOpenStorageKey(targetOne))).toBe('true');

        fireEvent.click(await screen.findByTestId('work-item-ask-ai-btn'));
        const targetTwo = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-2' };
        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens').getAttribute('data-work-item-id')).toBe('wi-2'));
        expect(localStorage.getItem(getReviewChatOpenStorageKey(targetTwo))).toBe('true');
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetTwo))).toBeNull();
    });

    it('pins feature-flagged Work Item chat into a resizable desktop side column', async () => {
        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        fireEvent.click(await screen.findByTestId('work-item-ask-ai-btn'));
        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens')).toBeTruthy());

        fireEvent.click(screen.getByTestId('mock-chat-pin'));

        const target = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-1' };
        await waitFor(() => expect(screen.getByTestId('work-item-chat-side-column')).toBeTruthy());
        expect(screen.getByTestId('work-item-detail-content')).toBeTruthy();
        expect(screen.getByTestId('work-item-chat-side-column')).toHaveStyle({ width: '432px' });
        expect(screen.getByTestId('work-item-chat-side-panel').getAttribute('data-work-item-id')).toBe('wi-1');
        expect(screen.queryByTestId('work-item-chat-side-panel-container')).toBeNull();
        expect(localStorage.getItem(getReviewChatPlacementStorageKey(target))).toBe('side-panel');
        expect(chatFrameProps.last.onPin).toBeUndefined();
        expect(chatFrameProps.last.onUnpin).toEqual(expect.any(Function));

        fireEvent.mouseDown(screen.getByTestId('work-item-chat-resize-handle'), { clientX: 500 });
        expect(resizeMocks.handleMouseDown).toHaveBeenCalledTimes(1);
        const lastResizeCall = resizeMocks.calls[resizeMocks.calls.length - 1];
        expect(lastResizeCall).toMatchObject({
            initialWidth: 360,
            minWidth: 200,
            maxWidth: 600,
            storageKey: 'coc.workItemChatPanel.width.ws-1.wi-1',
            direction: 'right',
        });
        expect(lastResizeCall.storageKey).not.toBe('coc.commitChatPanel.width');
    });

    it('closes a minimized Work Item chat without clearing another Work Item lens state', async () => {
        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        const targetOne = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-1' };
        const targetTwo = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-2' };

        fireEvent.click(await screen.findByTestId('work-item-ask-ai-btn'));
        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens')).toBeTruthy());

        fireEvent.click(screen.getByTestId('mock-chat-minimize'));
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetOne))).toBe('true');
        localStorage.setItem(getReviewChatMinimizedStorageKey(targetTwo), 'true');

        fireEvent.click(screen.getByTestId('mock-chat-close'));

        await waitFor(() => expect(screen.queryByTestId('work-item-chat-lens')).toBeNull());
        expect(localStorage.getItem(getReviewChatOpenStorageKey(targetOne))).toBe('false');
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetOne))).toBeNull();
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetTwo))).toBe('true');

        fireEvent.click(screen.getByTestId('work-item-ask-ai-btn'));

        await waitFor(() => {
            expect(screen.getByTestId('work-item-chat-lens')).toHaveAttribute('data-work-item-id', 'wi-1');
        });
        expect(screen.getByTestId('work-item-chat-lens')).toHaveAttribute('data-minimized', 'false');
    });

    it('clears the current Work Item chat visibility state when the Work Item is deleted', async () => {
        const onBack = vi.fn();
        const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={onBack} />);

        const targetOne = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-1' };
        const targetTwo = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-2' };

        fireEvent.click(await screen.findByTestId('work-item-ask-ai-btn'));
        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens')).toBeTruthy());
        fireEvent.click(screen.getByTestId('mock-chat-minimize'));
        localStorage.setItem(getReviewChatOpenStorageKey(targetTwo), 'true');
        localStorage.setItem(getReviewChatMinimizedStorageKey(targetTwo), 'true');

        fireEvent.click(screen.getByTestId('work-item-delete-btn'));

        await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('local_ws-1', 'wi-1', { workspaceId: 'ws-1' }));
        expect(confirm).toHaveBeenCalledWith('Delete this work item?');
        expect(onBack).toHaveBeenCalledTimes(1);
        expect(localStorage.getItem(getReviewChatOpenStorageKey(targetOne))).toBe('false');
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetOne))).toBeNull();
        expect(localStorage.getItem(getReviewChatOpenStorageKey(targetTwo))).toBe('true');
        expect(localStorage.getItem(getReviewChatMinimizedStorageKey(targetTwo))).toBe('true');
    });

    it('keeps the lens presentation on non-desktop viewports when the feature flag is enabled', async () => {
        breakpointState.current = { isMobile: true, isTablet: false, isDesktop: false, breakpoint: 'mobile' };
        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" isMobile onBack={vi.fn()} />);

        await screen.findByTestId('work-item-ask-ai-btn');
        fireEvent.click(screen.getByTestId('work-item-ask-ai-btn'));

        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens')).toBeTruthy());
        expect(screen.queryByTestId('work-item-chat-side-panel')).toBeNull();

        fireEvent.click(screen.getByTestId('mock-chat-pin'));

        await waitFor(() => expect(screen.getByTestId('work-item-chat-side-panel-container')).toBeTruthy());
        expect(screen.getByTestId('work-item-chat-side-panel')).toBeTruthy();
        expect(screen.queryByTestId('work-item-chat-side-column')).toBeNull();
        expect(screen.queryByTestId('work-item-chat-resize-handle')).toBeNull();
    });

    it('keeps the lens presentation on tablet viewports when the feature flag is enabled', async () => {
        breakpointState.current = { isMobile: false, isTablet: true, isDesktop: false, breakpoint: 'tablet' };
        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        await screen.findByTestId('work-item-ask-ai-btn');
        fireEvent.click(screen.getByTestId('work-item-ask-ai-btn'));

        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens')).toBeTruthy());
        expect(screen.queryByTestId('work-item-chat-side-panel')).toBeNull();
    });

    it('uses the non-lens fallback panel when the commit chat lens flag is disabled', async () => {
        configMocks.isCommitChatLensEnabled.mockReturnValue(false);
        const { rerender } = render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        await screen.findByTestId('work-item-ask-ai-btn');
        fireEvent.click(screen.getByTestId('work-item-ask-ai-btn'));

        await waitFor(() => expect(screen.getByTestId('work-item-chat-panel-fallback')).toBeTruthy());
        expect(screen.queryByTestId('work-item-chat-lens')).toBeNull();

        rerender(<WorkItemDetail workItemId="wi-2" workspaceId="ws-1" onBack={vi.fn()} />);

        await waitFor(() => expect(screen.queryByTestId('work-item-chat-panel-fallback')).toBeNull());
    });

    it('passes only safe saved Work Item labels to chat for remote-backed items', async () => {
        const remoteItem = {
            ...makeItem('wi-remote', 'Remote issue title', 42),
            description: 'remote secret description',
            source: 'github',
            sourceId: 'remote-provider-id',
            successCriteria: 'private success criteria',
            plan: {
                version: 2,
                content: 'raw plan content',
                updatedAt: '2026-06-08T00:00:00.000Z',
            },
            githubMirror: {
                owner: 'octo',
                repo: 'repo',
                issueNumber: 42,
                issueUrl: 'https://github.com/octo/repo/issues/42',
                lastSyncedAt: '2026-06-08T00:00:00.000Z',
            },
            providerCredentials: { token: 'remote-secret-token' },
        };
        itemsById.set('wi-remote', remoteItem as ReturnType<typeof makeItem>);

        render(<WorkItemDetail workItemId="wi-remote" workspaceId="ws-1" onBack={vi.fn()} />);

        fireEvent.click(await screen.findByTestId('work-item-ask-ai-btn'));

        await waitFor(() => {
            expect(screen.getByTestId('work-item-chat-lens')).toHaveAttribute('data-work-item-id', 'wi-remote');
        });
        const props = chatFrameProps.last as Record<string, unknown>;
        expect(props).toMatchObject({
            workspaceId: 'ws-1',
            workItemId: 'wi-remote',
            workItemNumber: 42,
            title: 'Remote issue title',
            status: 'planning',
            type: 'bug',
            hasUnsavedChanges: false,
        });
        for (const unsafeField of [
            'description',
            'source',
            'sourceId',
            'successCriteria',
            'plan',
            'githubMirror',
            'azureBoardsMirror',
            'providerCredentials',
            'taskId',
            'processId',
            'executionHistory',
            'changes',
            'tags',
        ]) {
            expect(props).not.toHaveProperty(unsafeField);
        }
        expect(JSON.stringify(props)).not.toContain('remote secret description');
        expect(JSON.stringify(props)).not.toContain('raw plan content');
        expect(JSON.stringify(props)).not.toContain('remote-secret-token');
        expect(JSON.stringify(props)).not.toContain('github.com/octo/repo');
    });

    it('does not show the Ask AI entry point or restored chat while the Work Item is loading', async () => {
        const pendingItem = deferred<ReturnType<typeof makeItem>>();
        const target = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-1' };
        localStorage.setItem(getReviewChatOpenStorageKey(target), 'true');
        mockGet.mockReturnValueOnce(pendingItem.promise);

        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        expect(screen.queryByTestId('work-item-ask-ai-btn')).toBeNull();
        expect(screen.queryByTestId('work-item-chat-lens')).toBeNull();

        await act(async () => {
            pendingItem.resolve(makeItem('wi-1', 'Saved title one', 7));
            await pendingItem.promise;
        });

        expect(await screen.findByTestId('work-item-ask-ai-btn')).toBeTruthy();
        await waitFor(() => expect(screen.getByTestId('work-item-chat-lens')).toHaveAttribute('data-work-item-id', 'wi-1'));
    });

    it('does not restore persisted chat state after the selected Work Item fails to load', async () => {
        const target = { type: 'work-item' as const, workspaceId: 'ws-1', workItemId: 'wi-1' };
        localStorage.setItem(getReviewChatOpenStorageKey(target), 'true');
        mockGet.mockRejectedValueOnce(new Error('Failed to load selected Work Item'));

        render(<WorkItemDetail workItemId="wi-1" workspaceId="ws-1" onBack={vi.fn()} />);

        expect(await screen.findByText('Failed to load selected Work Item')).toBeTruthy();
        expect(screen.queryByTestId('work-item-ask-ai-btn')).toBeNull();
        expect(screen.queryByTestId('work-item-chat-lens')).toBeNull();
        expect(localStorage.getItem(getReviewChatOpenStorageKey(target))).toBe('true');
    });
});
