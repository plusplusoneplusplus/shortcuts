import { targetToken } from '../../../../src/server/shared/sentinel-target-reference';
import { publishDashboardTopology } from '../../../../src/server/spa/client/react/shared/dashboard-discovery/topology';
/**
 * Tests for NewChatArea — the empty-state chat component on the Activity tab.
 */
/* @vitest-environment jsdom */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor, within } from '@testing-library/react';
import React from 'react';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const { mockRalphRepos, mockQueueDispatch, mockInheritDraftPanelTabs, mockAppState, mockFetch, mockAppDispatch, mockEnqueueBaseUrls, mockModelCommand, mockSlashCommands, mockEnqueueTask, mockDraftStore, mockDefaultModelResult, mockRalphEnabled, mockForEachEnabled, mockMapReduceEnabled, mockSentinelEnabled, mockSessionContextAttachmentsEnabled, mockGetLlmToolsConfig, mockAgentProvidersResponse, mockEffortLevelsEnabled, mockEffortTiers, mockChatStyleEnabled, mockDefaultChatStyle, mockRepoPrefs, mockPatchRepo } = vi.hoisted(() => ({
    mockRalphRepos: { value: [] as any[] },
    mockQueueDispatch: vi.fn(),
    mockInheritDraftPanelTabs: vi.fn(),
    mockAppState: {
        workspaces: [{ id: 'ws-1', rootPath: '/home/user/repo' }],
        onboardingProgress: { hasUsedChat: false },
    } as Record<string, any>,
    mockFetch: vi.fn(),
    mockAppDispatch: vi.fn(),
    mockEnqueueTask: vi.fn(),
    /** Base URL of the client each enqueue went through (undefined = local origin). */
    mockEnqueueBaseUrls: [] as (string | undefined)[],
    mockModelCommand: {
        modelMenuVisible: false,
        modelFilter: '',
        filteredModels: [],
        modelHighlightIndex: 0,
        modelOverride: null as string | null,
        setModelOverride: vi.fn(),
        handleModelSelect: vi.fn(),
        showModelMenu: vi.fn(),
        dismissModelMenu: vi.fn(),
        handleModelKeyDown: vi.fn(() => false),
        setModelFilter: vi.fn(),
    },
    mockSlashCommands: {
        menuVisible: false,
        menuFilter: '',
        filteredSkills: [],
        highlightIndex: 0,
        handleInputChange: vi.fn(),
        handleKeyDown: vi.fn(() => false),
        selectSkill: vi.fn(),
        parseAndExtract: vi.fn(() => ({ skills: [], prompt: '' })),
        dismissMenu: vi.fn(),
    },
    mockDraftStore: {
        getDraft: vi.fn(() => null),
        setDraft: vi.fn(),
        clearDraft: vi.fn(),
        newChatDraftKey: vi.fn((wsId?: string) => `new-chat:${wsId ?? '__global__'}`),
    },
    mockDefaultModelResult: {
        effectiveModel: undefined as string | undefined,
        effectiveModelName: undefined as string | undefined,
    },
    mockRalphEnabled: { value: false },
    mockForEachEnabled: { value: false },
    mockMapReduceEnabled: { value: false },
    mockSentinelEnabled: { value: false },
    mockSessionContextAttachmentsEnabled: { value: false },
    mockEffortLevelsEnabled: { value: false },
    mockChatStyleEnabled: { value: false },
    mockDefaultChatStyle: { value: 'default' as string },
    mockPatchRepo: vi.fn(),
    mockRepoPrefs: { value: {} as Record<string, unknown>, reads: vi.fn() },
    mockEffortTiers: { value: {} as Record<string, { model: string; reasoningEffort?: string | null }> },
    mockGetLlmToolsConfig: vi.fn(),
    mockAgentProvidersResponse: {
        providers: [
            { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
            { id: 'codex', label: 'Codex', enabled: false, available: false },
            { id: 'claude', label: 'Claude', enabled: false, available: false, reason: 'Claude Code not installed' },
        ],
    },
}));

vi.mock('../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelOpen', () => ({
    inheritDraftPanelTabs: mockInheritDraftPanelTabs,
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/ChatDetail', () => ({
    ChatDetail: ({ taskId, workspaceId, sourceSelectionId }: any) =>
        <div data-testid="launched-chat-detail">{sourceSelectionId ?? workspaceId}/{taskId}</div>,
}));
vi.mock('../../../../src/server/spa/client/react/contexts/PopOutContext', () => ({
    usePopOut: () => ({ poppedOutTasks: new Set(), markRestored: vi.fn() }),
}));
vi.mock('../../../../src/server/spa/client/react/contexts/FloatingChatsContext', () => ({
    useFloatingChats: () => ({ floatingChats: new Map(), unfloatChat: vi.fn() }),
}));

const OriginalFileReader = globalThis.FileReader;

function mockFileReader() {
    globalThis.FileReader = function (this: any) {
        this.onload = null;
        this.readAsDataURL = (file: File) => {
            if (this.onload) {
                const mimeType = file.type || 'application/octet-stream';
                this.onload({ target: { result: `data:${mimeType};base64,test` } });
            }
        };
    } as any;
}

function restoreFileReader() {
    if (OriginalFileReader) {
        globalThis.FileReader = OriginalFileReader;
    }
}

vi.mock('../../../../src/server/spa/client/react/contexts/QueueContext', () => ({
    useQueue: () => ({ state: {}, dispatch: mockQueueDispatch }),
}));

vi.mock('../../../../src/server/spa/client/react/contexts/AppContext', () => ({
    useApp: () => ({ state: mockAppState, dispatch: mockAppDispatch }),
}));

// RalphLaunchDialog → useRalphExecutionRepoTargets reads the repo list from
// ReposContext. Provide the source workspace so the execution-repo selector
// defaults to it and the launch posts the expected workspace root.
vi.mock('../../../../src/server/spa/client/react/contexts/ReposContext', () => ({
    useRepos: () => ({
        repos: mockRalphRepos.value,
        loading: false,
        fetchRepos: vi.fn(),
        unseenCounts: {},
    }),
}));

vi.mock('../../../../src/server/spa/client/react/utils/config', () => ({
    isContainerMode: () => false,
    isVoiceDictationEnabled: () => false,
    getApiBase: () => '/api',
    getConfig: () => ({ apiBasePath: '/api' }),
    getFeatureValue: () => mockSentinelEnabled.value,
    isRalphEnabled: () => mockRalphEnabled.value,
    isRalphMultiAgentGrillEnabled: () => false,
    isForEachEnabled: () => mockForEachEnabled.value,
    isMapReduceEnabled: () => mockMapReduceEnabled.value,
    isSentinelEnabled: () => mockSentinelEnabled.value,
    isCronEnabled: () => false,
    isCanvasEnabled: () => false,
    getDefaultProvider: () => 'copilot' as const,
    getConfiguredDefaultProvider: () => 'copilot' as const,
    isAutoAgentProviderRoutingEnabled: () => false,
    isEffortLevelsEnabled: () => mockEffortLevelsEnabled.value,
    isChatStyleSelectorEnabled: () => mockChatStyleEnabled.value,
    isComposerWordHintEnabled: () => true,
    getDefaultChatStyle: () => mockDefaultChatStyle.value,
    DASHBOARD_CONFIG_UPDATED_EVENT: 'dashboard-config-updated',
    isSessionContextAttachmentsEnabled: () => mockSessionContextAttachmentsEnabled.value,
    isGitWorktreeExecutionEnabled: () => false,
    isDiffContentSearchEnabled: () => false,
}));

vi.mock('../../../../src/server/spa/client/react/api/cocClient', () => {
    const makeClient = (baseUrl?: string) => ({
        options: { baseUrl: baseUrl ?? '', apiBasePath: '/api' },
        git: { getWorkingTreeChanges: async () => ({ changes: workingChangesDrag.changes }), listDiffComments: async () => ({ comments: [] }) },
        health: { get: async () => (await mockFetch(`${baseUrl ?? ''}/api/health`)).json() },
        request: async (path: string) => (await mockFetch(`${baseUrl ?? ''}/api${path}`)).json(),
        queue: {
            // Record which server each enqueue went to so remote-routing tests can
            // assert the chat landed on the clone's own host, not the page origin.
            enqueue: (body: any) => {
                mockEnqueueBaseUrls.push(baseUrl);
                return mockEnqueueTask(body);
            },
        },
        preferences: {
            patchGlobal: vi.fn().mockResolvedValue({}),
            getRepo: (workspaceId: string) => {
                mockRepoPrefs.reads(workspaceId, baseUrl);
                return Promise.resolve(mockRepoPrefs.value);
            },
            patchRepo: mockPatchRepo,
            getLlmToolsConfig: mockGetLlmToolsConfig,
        },
        skills: { listAllWorkspace: vi.fn().mockResolvedValue({ merged: [] }) },
        agentProviders: { list: vi.fn().mockResolvedValue(mockAgentProvidersResponse), getReasoningEfforts: vi.fn().mockResolvedValue({ reasoningEfforts: {} }),
            getEffortTiers: vi.fn().mockImplementation(() => Promise.resolve({ effortTiers: mockEffortTiers.value })) },
    });
    return {
        getSpaCocClient: () => makeClient(undefined),
        // Remote-clone paths route through getCocClientFor(baseUrl); serve the
        // same fake client so a registered remote workspace can render.
        getCocClientFor: (baseUrl?: string) => makeClient(baseUrl),
        getSpaCocClientErrorMessage: (err: any, fallback: string) =>
            (err instanceof Error ? err.message : undefined) || fallback,
    };
});

vi.mock('../../../../src/server/spa/client/react/hooks/useModels', () => ({
    useModels: () => ({ models: [
        { id: 'gpt-5.4', name: 'GPT-5.4', tokenLimit: 128000, enabled: true },
        { id: 'claude-sonnet-4.6', name: 'Claude Sonnet 4.6', tokenLimit: 128000, enabled: true },
    ], loading: false, error: null, reload: vi.fn() }),
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/hooks/useSlashCommands', () => ({
    useSlashCommands: () => mockSlashCommands,
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/hooks/useModelCommand', () => ({
    useModelCommand: () => mockModelCommand,
    selectPickableModels: (models: unknown[]) => models,
}));

vi.mock('../../../../src/server/spa/client/react/hooks/useDefaultModelForMode', () => ({
    useDefaultModelForMode: () => mockDefaultModelResult,
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/hooks/useDraftStore', () => ({
    getDraft: (...args: any[]) => mockDraftStore.getDraft(...args),
    setDraft: (...args: any[]) => mockDraftStore.setDraft(...args),
    clearDraft: (...args: any[]) => mockDraftStore.clearDraft(...args),
    newChatDraftKey: (...args: any[]) => mockDraftStore.newChatDraftKey(...args),
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/SlashCommandMenu', () => ({
    SlashCommandMenu: () => null,
    META_SKILL_ITEMS: [],
    getMetaSkillItems: () => [],
    mergeSkillsWithMeta: (skills: any[]) => skills,
}));

vi.mock('../../../../src/server/spa/client/react/features/chat/ModelCommandMenu', () => ({
    ModelCommandMenu: () => null,
}));

// Hoisted mock state for the prompt-autocomplete hook so individual tests
// can inject a fake completion to verify Tab acceptance / Escape dismissal.
const { mockAutocomplete } = vi.hoisted(() => ({
    mockAutocomplete: {
        completion: '' as string,
        accept: vi.fn(() => ''),
        dismiss: vi.fn(),
    },
}));

vi.mock('../../../../src/server/spa/client/react/hooks/usePromptAutocomplete', () => ({
    usePromptAutocomplete: () => mockAutocomplete,
}));

vi.mock('../../../../src/server/spa/client/react/hooks/usePromptAutocompleteEnabled', () => ({
    usePromptAutocompleteEnabled: () => true,
}));

// Hoisted mock state for the prompt-history hook.
const { mockHistory } = vi.hoisted(() => ({
    mockHistory: {
        handleKeyDown: vi.fn(() => false),
        reset: vi.fn(),
    },
}));

vi.mock('../../../../src/server/spa/client/react/hooks/useChatPromptHistory', () => ({
    useChatPromptHistory: () => mockHistory,
}));

// Minimal RichTextInput mock
vi.mock('../../../../src/server/spa/client/react/shared/RichTextInput', async () => {
    const R = await import('react');
    return {
        RichTextInput: R.forwardRef((props: any, ref: any) => {
            const [val, setVal] = R.useState('');
            const inputRef = R.useRef<HTMLInputElement>(null);
            R.useImperativeHandle(ref, () => ({
                getValue: () => val,
                setValue: (text: string) => setVal(text),
                focus: () => inputRef.current?.focus(),
            }), [val]);
            return R.createElement('input', {
                ref: inputRef,
                'data-testid': props['data-testid'],
                value: val,
                disabled: props.disabled,
                placeholder: props.placeholder,
                onChange: (e: any) => {
                    setVal(e.target.value);
                    props.onChange?.(e.target.value, e.target.selectionStart ?? 0);
                },
                onKeyDown: props.onKeyDown,
                'data-ghost': props.ghostText ?? '',
            });
        }),
    };
});

import { attachSelectionToChat, resetActiveChatAttach } from '../../../../src/server/spa/client/react/features/chat/activeChatAttach';
import { BrowserAnnotationSession, type BrowserAnnotationSelection } from '../../../../src/server/spa/client/react/shared/file-path/browser-annotation';
import { applyBrowserAnnotationEvents, getBrowserAnnotationChips, newChatBrowserAnnotationOwner,
    resetBrowserAnnotationChipsForTest, sendImmediateBrowserAnnotation } from '../../../../src/server/spa/client/react/shared/file-path/browser-annotation-chips';
import { WorkspaceOwnerContext } from '../../../../src/server/spa/client/react/repos/workspaceOwnerContext';
import { InitialChatComposer, NewChatArea } from '../../../../src/server/spa/client/react/features/chat/NewChatArea';
import {
    createFileSelectionContextPayload,
    createDiffSelectionContextDragPayload,
    FILE_PATH_DRAG_KIND,
    FILE_PATH_DRAG_MIME,
    GIT_COMMIT_CONTEXT_DRAG_KIND,
    POINTER_CONTEXT_DRAG_MIME,
    RALPH_SESSION_CONTEXT_DRAG_KIND,
    RALPH_SESSION_CONTEXT_DRAG_MIME,
    SESSION_CONTEXT_DRAG_KIND,
    SESSION_CONTEXT_DRAG_MIME,
    type GitCommitContextDragPayload,
    type RalphSessionContextDragPayload,
    type SessionContextDragPayload,
} from '../../../../src/server/spa/client/react/features/chat/sessionContextDrag';
import {
    peekNewChatSeedContext,
    pushNewChatSeedContext,
    resetNewChatSeedContext,
} from '../../../../src/server/spa/client/react/features/chat/newChatSeedContext';
import { notesChatDraftKey } from '../../../../src/server/spa/client/react/features/notes/hooks/useNotesChat';
import {
    registerCloneBaseUrls,
    resetCloneRegistryForTests,
    setActiveCloneForRouting,
} from '../../../../src/server/spa/client/react/repos/cloneRegistry';
import { __resetChatStyleSelectorFlagCache } from '../../../../src/server/spa/client/react/hooks/feature-flags/useChatStyleSelectorEnabled';
import { UnifiedPanelHostProvider } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelHost';

import { resolveDashboardRoute, type RouteContext } from '../../../../src/server/spa/client/react/layout/dashboardRoutes';

import { ChatDetailPane } from '../../../../src/server/spa/client/react/features/chat/ChatDetailPane';

function makeCommitPayload(overrides: Partial<GitCommitContextDragPayload> = {}): GitCommitContextDragPayload {
    return {
        kind: GIT_COMMIT_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId: 'ws-1',
        commitHash: 'abcdef1234567890',
        shortHash: 'abcdef1',
        label: 'Commit abcdef1',
        subject: 'Add drop target',
        title: 'Add drop target',
        ...overrides,
    };
}

function makeSessionPayload(overrides: Partial<SessionContextDragPayload> = {}): SessionContextDragPayload {
    return {
        kind: SESSION_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId: 'ws-1',
        sourceProcessId: 'source-process-123456',
        title: 'Source chat',
        status: 'completed',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
        ...overrides,
    };
}

function makeRalphPayload(overrides: Partial<RalphSessionContextDragPayload> = {}): RalphSessionContextDragPayload {
    return {
        kind: RALPH_SESSION_CONTEXT_DRAG_KIND,
        version: 1,
        sourceWorkspaceId: 'ws-1',
        sourceRalphSessionId: 'ralph-session-0001',
        title: 'Ralph source',
        displayLabel: 'Ralph source - 2 iter',
        phase: 'executing',
        status: 'running',
        lastActivityAt: '2026-01-01T00:00:00.000Z',
        childProcessIds: ['grill-proc', 'iter-1', 'iter-2'],
        processCount: 3,
        iterationCount: 2,
        ...overrides,
    };
}

function makeSessionDataTransfer(payload: unknown, mime = SESSION_CONTEXT_DRAG_MIME) {
    return {
        types: [mime],
        dropEffect: 'none',
        getData: vi.fn((format: string) => format === mime ? JSON.stringify(payload) : ''),
    };
}

function makeUnsupportedDataTransfer() {
    return {
        types: ['text/plain'],
        dropEffect: 'none',
        getData: vi.fn(() => 'not coc context'),
    };
}

const ATTACHMENT_DRAFT_PREFIX = 'coc.attachmentDraft.';

function attachmentDraftStorageKey(draftKey: string): string {
    return `${ATTACHMENT_DRAFT_PREFIX}${draftKey}`;
}

function selectRalphMode() {
    fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
    fireEvent.click(screen.getByTestId('workflow-mode-option-ralph'));
}

beforeEach(() => {
    vi.clearAllMocks();
    resetBrowserAnnotationChipsForTest();
    mockQueueDispatch.mockReset();
    mockRalphRepos.value = [{ workspace: { id: 'ws-1', name: 'repo', rootPath: '/home/user/repo' } }];
    history.replaceState(null, '', '#repos/ws-1/chats');
    mockAppState.workspaces = [{ id: 'ws-1', rootPath: '/home/user/repo' }];
    mockAppState.onboardingProgress = { hasUsedChat: false };
    mockModelCommand.modelOverride = null;
    mockModelCommand.modelMenuVisible = false;
    mockDefaultModelResult.effectiveModel = undefined;
    mockDefaultModelResult.effectiveModelName = undefined;
    mockEnqueueTask.mockResolvedValue({ task: { id: 'default-task' } });
    mockAutocomplete.completion = '';
    mockAutocomplete.accept = vi.fn(() => '');
    mockAutocomplete.dismiss = vi.fn();
    mockHistory.handleKeyDown = vi.fn(() => false);
    mockHistory.reset = vi.fn();
    mockDraftStore.getDraft.mockReturnValue(null);
    mockRalphEnabled.value = false;
    mockForEachEnabled.value = false;
    mockMapReduceEnabled.value = false;
    mockSentinelEnabled.value = false;
    mockSessionContextAttachmentsEnabled.value = false;
    mockEffortLevelsEnabled.value = false;
    mockChatStyleEnabled.value = false;
    mockDefaultChatStyle.value = 'default';
    mockRepoPrefs.value = {};
    mockPatchRepo.mockReset();
    mockPatchRepo.mockResolvedValue({});
    mockEffortTiers.value = {};
    mockAgentProvidersResponse.providers = [
        { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
        { id: 'codex', label: 'Codex', enabled: false, available: false },
        { id: 'claude', label: 'Claude', enabled: false, available: false, reason: 'Claude Code not installed' },
    ];
    mockGetLlmToolsConfig.mockResolvedValue({
        tools: [{ name: 'get_conversation', label: 'Get Conversation', description: '', enabledByDefault: true }],
        disabledLlmTools: [],
        conversationRetrievalAvailable: true,
    });
    // Stub fetch for non-queue uses (e.g. useOnboardingPreferences → patchGlobalPreferences)
    globalThis.fetch = mockFetch;
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
    resetCloneRegistryForTests();
    mockEnqueueBaseUrls.length = 0;
    __resetChatStyleSelectorFlagCache();
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreFileReader();
});

describe('NewChatArea', () => {
    function annotationFixture(routingRef = 'ws-1', comment = 'Fix the selected area') {
        const owner = newChatBrowserAnnotationOwner('ws-1', routingRef);
        const session = new BrowserAnnotationSession({ supported: true, start: vi.fn(async () => true),
            stop: vi.fn(async () => {}), remove: vi.fn(async () => {}), setEnabled: vi.fn(async () => {}),
            onEvent: vi.fn(() => vi.fn()) }, 'view', routingRef, vi.fn());
        const selection: BrowserAnnotationSelection = { type: 'selection', kind: 'area', immediate: false, captureId: '1',
            rect: { x: 10, y: 20, width: 30, height: 40 },
            page: { url: 'https://example.test/', title: 'Example', viewport: { width: 800, height: 600, devicePixelRatio: 2 } } };
        const image = { dataUrl: 'data:image/png;base64,aGVsbG8=', width: 60, height: 80 };
        const save = (text = comment) => applyBrowserAnnotationEvents(owner, session,
            [{ type: 'comment', id: '1', number: 1, comment: text, selection }]);
        applyBrowserAnnotationEvents(owner, session, [{ ...selection, image }]);
        save();
        return { owner, session, image, save };
    }

    it.each(['ws-1', 'remote:server-a:ws-1'])('sends annotation-only first messages to exact owner %s with PNGs', async route => {
        registerCloneBaseUrls([{ workspaceId: 'ws-1', serverId: 'server-a', baseUrl: 'https://owner.example' }]);
        setActiveCloneForRouting(route);
        const f = annotationFixture(route);
        const other = annotationFixture(route === 'ws-1' ? 'remote:server-a:ws-1' : 'ws-1', 'Other server');
        render(<NewChatArea workspaceId="ws-1" sourceSelectionId={route} />);
        expect(screen.getByTestId('browser-annotation-chips').textContent).toContain('Fix the selected area');
        expect(screen.getByTestId('browser-annotation-chips').textContent).not.toContain('Other server');
        expect(screen.getByTestId('new-chat-send-btn')).not.toBeDisabled();
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        const payload = mockEnqueueTask.mock.calls[0][0].payload;
        expect(payload.prompt).toContain('Fix the selected area');
        expect(payload.prompt).toContain('https://example.test/');
        expect(payload.prompt).not.toContain(f.image.dataUrl);
        expect(payload.attachments).toEqual([expect.objectContaining({ dataUrl: f.image.dataUrl, name: 'browser-annotation-group-1-pin-1.png' })]);
        expect(mockEnqueueBaseUrls).toEqual([route === 'ws-1' ? undefined : 'https://owner.example']);
        expect(getBrowserAnnotationChips(f.owner)).toEqual([]);
        expect(getBrowserAnnotationChips(other.owner)).toHaveLength(1);
    });

    it('keeps explicit local annotation sends on the local owner with a colliding active remote', async () => {
        registerCloneBaseUrls([{ workspaceId: 'ws-1', serverId: 'server-a', baseUrl: 'https://owner.example' }]);
        setActiveCloneForRouting('remote:server-a:ws-1');
        const f = annotationFixture();
        annotationFixture('remote:server-a:ws-1', 'Remote comment');
        render(<WorkspaceOwnerContext.Provider value={{ workspaceId: 'ws-1', selectionId: 'ws-1' }}>
            <NewChatArea workspaceId="ws-1" sourceSelectionId="ws-1" />
        </WorkspaceOwnerContext.Provider>);
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        expect(mockEnqueueBaseUrls).toEqual([undefined]);
        expect(mockEnqueueTask.mock.calls[0][0].payload.prompt).not.toContain('Remote comment');
        expect(getBrowserAnnotationChips(f.owner)).toEqual([]);
    });

    it.each(['ws-1', 'remote:server-a:ws-1'])('sends one immediate annotation on %s while preserving draft and other chips', async route => {
        registerCloneBaseUrls([{ workspaceId: 'ws-1', serverId: 'server-a', baseUrl: 'https://owner.example' }]);
        setActiveCloneForRouting(route);
        const f = annotationFixture(route);
        const other = annotationFixture(route, 'Keep queued');
        mockFileReader();
        render(<NewChatArea workspaceId="ws-1" sourceSelectionId={route} />);
        fireEvent.click(screen.getByTestId('mode-pill-autopilot'));
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: '/browser Keep draft' } });
        await act(async () => {
            fireEvent.change(screen.getByTestId('new-chat-file-input-hidden'), {
                target: { files: [new File(['draft'], 'draft.md', { type: 'text/markdown' })] },
            });
        });
        const originalHash = location.hash;
        await act(async () => { await sendImmediateBrowserAnnotation(getBrowserAnnotationChips(f.owner)[0]); });
        const payload = mockEnqueueTask.mock.calls[0][0].payload;
        expect(payload.mode).toBe('autopilot');
        expect(payload.prompt).toContain('Fix the selected area');
        expect(payload.prompt).not.toContain('Keep draft');
        expect(payload.prompt).not.toContain('Keep queued');
        expect(payload.attachments).toEqual([expect.objectContaining({ dataUrl: f.image.dataUrl })]);
        expect(mockEnqueueBaseUrls).toEqual([route === 'ws-1' ? undefined : 'https://owner.example']);
        expect(getBrowserAnnotationChips(f.owner)).toEqual([expect.objectContaining({ session: other.session })]);
        expect(screen.getByTestId('new-chat-input')).toHaveValue('/browser Keep draft');
        expect(screen.getByText('draft.md')).toBeTruthy();
        expect(screen.getByTestId('mode-pill-autopilot')).toHaveAttribute('aria-checked', 'true');
        expect(location.hash).toBe(originalHash);
        expect(mockQueueDispatch).not.toHaveBeenCalled();
        expect(mockDraftStore.clearDraft).not.toHaveBeenCalled();
        sessionStorage.removeItem(attachmentDraftStorageKey('new-chat:ws-1'));
    });

    it('keeps an immediate local send local with a colliding active remote owner', async () => {
        registerCloneBaseUrls([{ workspaceId: 'ws-1', serverId: 'server-a', baseUrl: 'https://owner.example' }]);
        setActiveCloneForRouting('remote:server-a:ws-1');
        const f = annotationFixture();
        const remote = annotationFixture('remote:server-a:ws-1', 'Remote comment');
        render(<WorkspaceOwnerContext.Provider value={{ workspaceId: 'ws-1', selectionId: 'ws-1' }}>
            <NewChatArea workspaceId="ws-1" sourceSelectionId="ws-1" />
        </WorkspaceOwnerContext.Provider>);
        await act(async () => { await sendImmediateBrowserAnnotation(getBrowserAnnotationChips(f.owner)[0]); });
        expect(mockEnqueueBaseUrls).toEqual([undefined]);
        expect(mockEnqueueTask.mock.calls[0][0].payload.prompt).not.toContain('Remote comment');
        expect(getBrowserAnnotationChips(remote.owner)).toHaveLength(1);
    });

    it('retains an immediate comment and draft after uncertain admission without retrying', async () => {
        const f = annotationFixture();
        mockEnqueueTask.mockRejectedValueOnce(new Error('Connection lost'));
        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Keep draft' } });
        await act(async () => {
            await expect(sendImmediateBrowserAnnotation(getBrowserAnnotationChips(f.owner)[0])).rejects.toThrow('Connection lost');
        });
        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        expect(getBrowserAnnotationChips(f.owner)[0].image).toBe(f.image);
        expect(screen.getByTestId('new-chat-input')).toHaveValue('Keep draft');
        expect(screen.getByText('Connection lost')).toBeTruthy();
    });

    it.each(['navigate', 'edit'] as const)('consumes only the accepted immediate snapshot during %s', async change => {
        const f = annotationFixture();
        let accept!: (value: any) => void;
        mockEnqueueTask.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
        const view = render(<NewChatArea workspaceId="ws-1" />);
        let pending!: Promise<void>;
        act(() => { pending = sendImmediateBrowserAnnotation(getBrowserAnnotationChips(f.owner)[0]); });
        if (change === 'navigate') view.unmount();
        else act(() => { f.save('Newer edit'); });
        await act(async () => { accept({ task: { id: 'created' } }); await pending; });
        expect(getBrowserAnnotationChips(f.owner)).toHaveLength(change === 'navigate' ? 0 : 1);
        if (change === 'edit') expect(getBrowserAnnotationChips(f.owner)[0].comment).toBe('Newer edit');
        expect(mockQueueDispatch).not.toHaveBeenCalled();
    });

    it('refuses overlapping immediate sends and ordinary sends while admission is pending', async () => {
        const f = annotationFixture();
        let accept!: (value: any) => void;
        mockEnqueueTask.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
        render(<NewChatArea workspaceId="ws-1" />);
        const chip = getBrowserAnnotationChips(f.owner)[0];
        let pending!: Promise<void>;
        act(() => { pending = sendImmediateBrowserAnnotation(chip); });
        await expect(sendImmediateBrowserAnnotation(chip)).rejects.toThrow('being sent');
        expect(screen.queryByTestId('new-chat-send-btn')).toBeNull();
        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        await act(async () => { accept({ task: { id: 'created' } }); await pending; });
    });

    it('refuses immediate launch in Ralph mode and retains the comment', async () => {
        mockRalphEnabled.value = true;
        const f = annotationFixture();
        render(<NewChatArea workspaceId="ws-1" />);
        selectRalphMode();
        await expect(sendImmediateBrowserAnnotation(getBrowserAnnotationChips(f.owner)[0])).rejects.toThrow('unavailable');
        expect(mockEnqueueTask).not.toHaveBeenCalled();
        expect(getBrowserAnnotationChips(f.owner)).toHaveLength(1);
    });

    it('reports pin cleanup failure after acceptance without making the message retryable', async () => {
        const f = annotationFixture();
        vi.spyOn(f.session, 'remove').mockRejectedValueOnce(new Error('Pin removal failed'));
        render(<NewChatArea workspaceId="ws-1" />);
        await act(async () => { await sendImmediateBrowserAnnotation(getBrowserAnnotationChips(f.owner)[0]); });
        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        expect(getBrowserAnnotationChips(f.owner)).toEqual([]);
        expect(screen.getByText('Pin removal failed')).toBeTruthy();
    });

    it('does not publish an immediate sender from an adapter that has not opted in', async () => {
        const f = annotationFixture();
        render(<InitialChatComposer workspaceId="ws-1" onSubmit={vi.fn()} />);
        await expect(sendImmediateBrowserAnnotation(getBrowserAnnotationChips(f.owner)[0])).rejects.toThrow('Open the annotation chat');
        expect(mockEnqueueTask).not.toHaveBeenCalled();
    });

    it('retains first-message comments, screenshots and text after admission failure', async () => {
        const f = annotationFixture();
        mockEnqueueTask.mockRejectedValueOnce(new Error('Server unavailable'));
        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Keep my draft' } });
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        expect(screen.getByText('Server unavailable')).toBeTruthy();
        expect(screen.getByTestId('new-chat-input')).toHaveValue('Keep my draft');
        expect(getBrowserAnnotationChips(f.owner)[0].image).toBe(f.image);
    });

    it('removes a first-message chip and its original pin', async () => {
        const f = annotationFixture();
        await f.session.start();
        const remove = vi.spyOn(f.session, 'remove');
        render(<NewChatArea workspaceId="ws-1" />);
        await act(async () => { fireEvent.click(screen.getByLabelText('Remove browser comment 1')); });
        expect(remove).toHaveBeenCalledWith('1');
        expect(screen.queryByTestId('browser-annotation-chip')).toBeNull();
        expect(screen.getByTestId('new-chat-send-btn')).toBeDisabled();
    });

    it.each(['navigate', 'edit'] as const)('acknowledges the admitted snapshot safely during %s', async change => {
        const f = annotationFixture();
        let accept!: (value: any) => void;
        mockEnqueueTask.mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
        const view = render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        await waitFor(() => expect(mockEnqueueTask).toHaveBeenCalledTimes(1));
        if (change === 'navigate') view.unmount();
        else act(() => { f.save('Newer edit'); });
        await act(async () => { accept({ task: { id: 'created' } }); });
        expect(getBrowserAnnotationChips(f.owner)).toHaveLength(change === 'navigate' ? 0 : 1);
        if (change === 'edit') expect(getBrowserAnnotationChips(f.owner)[0].comment).toBe('Newer edit');
        expect(mockEnqueueTask.mock.calls[0][0].payload.prompt).toContain('Fix the selected area');
    });

    it('rejects too many first-message PNGs without clearing annotations or text', async () => {
        for (let i = 0; i < 11; i++) annotationFixture('ws-1', `Comment ${i}`);
        const owner = newChatBrowserAnnotationOwner('ws-1', 'ws-1');
        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Keep my text' } });
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        expect(mockEnqueueTask).not.toHaveBeenCalled();
        expect(screen.getByText(/Maximum 10 attachments/)).toBeTruthy();
        expect(screen.getByTestId('new-chat-input')).toHaveValue('Keep my text');
        expect(getBrowserAnnotationChips(owner)).toHaveLength(11);
    });

    it('keeps Activity annotations out of other initial-composer adapters', () => {
        const f = annotationFixture();
        render(<InitialChatComposer workspaceId="ws-1" onSubmit={vi.fn()} />);
        expect(screen.queryByTestId('browser-annotation-chip')).toBeNull();
        expect(screen.getByTestId('new-chat-send-btn')).toBeDisabled();
        expect(getBrowserAnnotationChips(f.owner)).toHaveLength(1);
    });

    it('restores and sends exact inline targets from an initial Sentinel draft', async () => {
        mockSentinelEnabled.value = true;
        const token = targetToken({ kind: 'workspace', serverIdentity: 'local-durable', workspaceId: 'ws-1' }, '#Local / shortcuts');
        const text = 'Discuss ' + token;
        mockDraftStore.getDraft.mockReturnValue({ text, mode: 'sentinel', updatedAt: Date.now() } as any);
        publishDashboardTopology('ws-1', [{ id: 'ws-1', name: 'shortcuts' } as any], 'local-durable');
        mockFetch.mockImplementation(async (url: string) => ({ ok: true, json: async () =>
            url.endsWith('/health') ? { serverIdentity: 'local-durable' }
            : url.endsWith('/config/runtime') ? { features: { sentinelTargetAutocompleteEnabled: true } }
            : { workspaces: [{ id: 'ws-1', name: 'shortcuts' }] } }));
        const onSubmit = vi.fn().mockResolvedValue('created-chat');
        render(<InitialChatComposer workspaceId="ws-1" onSubmit={onSubmit} />);
        await waitFor(() => expect((screen.getByTestId('new-chat-input') as HTMLInputElement).value).toContain('#Local / shortcuts'));
        fireEvent.keyDown(screen.getByTestId('new-chat-input'), { key: 'Enter', ctrlKey: true });
        await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
        expect(onSubmit.mock.calls[0][0]).toMatchObject({ mode: 'sentinel', prompt: text });
        expect(mockDraftStore.clearDraft).toHaveBeenCalled();
    });

    it('reuses workspace preferences after provider availability arrives and on warm reopen', async () => {
        mockRepoPrefs.value = { lastChatProvider: 'codex' };
        mockAgentProvidersResponse.providers = [
            { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
            { id: 'codex', label: 'Codex', enabled: true, available: true },
        ];
        const view = render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('agent-selector-chip-btn').textContent).toContain('Codex'));
        expect(mockRepoPrefs.reads).toHaveBeenCalledTimes(1);
        view.unmount();
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('agent-selector-chip-btn').textContent).toContain('Codex'));
        expect(mockRepoPrefs.reads).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
        fireEvent.click(screen.getByTestId('agent-option-copilot'));
        await waitFor(() => expect(screen.getByTestId('agent-selector-chip-btn').textContent).toContain('Copilot'));
        expect(mockRepoPrefs.reads).toHaveBeenCalledTimes(1);
    });

    it('renders hero text and input elements', () => {
        render(<NewChatArea workspaceId="ws-1" />);
        expect(screen.getByText('Start a new conversation')).toBeTruthy();
        expect(screen.getByText('Type a message below to begin')).toBeTruthy();
        expect(screen.getByTestId('new-chat-input')).toBeTruthy();
        expect(screen.getByTestId('new-chat-send-btn')).toBeTruthy();
    });

    it('root container declares theme-aware background (white in light, #1e1e1e in dark)', () => {
        // Regression: previously the new-chat empty state inherited no
        // explicit background, which rendered as pure black in dark mode.
        render(<NewChatArea workspaceId="ws-1" />);
        const root = screen.getByTestId('new-chat-area');
        expect(root.className).toContain('bg-white');
        expect(root.className).toContain('dark:bg-[#1e1e1e]');
    });

    it('send button is disabled when input is empty', () => {
        render(<NewChatArea workspaceId="ws-1" />);
        const btn = screen.getByTestId('new-chat-send-btn') as HTMLButtonElement;
        expect(btn.disabled).toBe(true);
    });

    it('send button has tooltip with keyboard shortcut hints', () => {
        render(<NewChatArea workspaceId="ws-1" />);
        const btn = screen.getByTestId('new-chat-send-btn');
        expect(btn.getAttribute('title')).toBe(
            'Send (Enter) · Shift+Enter for newline',
        );
    });

    it('send button shows the "Send" label', () => {
        render(<NewChatArea workspaceId="ws-1" />);
        const btn = screen.getByTestId('new-chat-send-btn');
        expect(btn.textContent).toContain('Send');
    });

    it('keeps the Activity initial composer on the full AI toolbar at desktop width', () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(900);

        render(<NewChatArea workspaceId="ws-1" />);

        expect(screen.getByTestId('new-chat-area').getAttribute('data-settings-layout')).toBe('full');
        expect(screen.queryByTestId('compact-ai-settings-chip')).toBeNull();
        expect(screen.getByTestId('agent-selector-chip-btn')).toBeTruthy();
        expect(screen.getByTestId('mode-selector')).toBeTruthy();
        expect(screen.getByTestId('model-picker-chip')).toBeTruthy();
        expect(screen.getByTestId('effort-pill-selector')).toBeTruthy();
        expect(screen.getByTestId('chat-toolbar-slash-btn')).toBeTruthy();
        expect(screen.getByTestId('new-chat-attach-btn')).toBeTruthy();
        expect(screen.queryByTestId('chat-toolbar-mention-btn')).toBeNull();
    });

    it('uses the compact AI settings chip when the Activity composer container is narrow', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);

        render(<NewChatArea workspaceId="ws-1" />);

        await waitFor(() => {
            expect(screen.getByTestId('new-chat-area').getAttribute('data-settings-layout')).toBe('compact');
        });
        expect(screen.getByTestId('compact-ai-settings-chip')).toBeTruthy();
        expect(screen.queryByTestId('agent-selector-chip-btn')).toBeNull();
        expect(screen.queryByTestId('mode-selector')).toBeNull();
        expect(screen.queryByTestId('model-picker-chip')).toBeNull();
        expect(screen.queryByTestId('effort-pill-selector')).toBeNull();
        expect(screen.queryByTestId('chat-toolbar-mention-btn')).toBeNull();
        expect(screen.getByTestId('chat-toolbar-slash-btn')).toBeTruthy();
        expect(screen.getByTestId('new-chat-attach-btn')).toBeTruthy();
        expect(screen.getByTestId('new-chat-send-btn')).toBeTruthy();
    });

    it('compacts already at medium container width (regression: 500–700px used to wrap the toolbar)', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);

        render(<NewChatArea workspaceId="ws-1" />);

        await waitFor(() => {
            expect(screen.getByTestId('new-chat-area').getAttribute('data-settings-layout')).toBe('compact');
        });
        expect(screen.getByTestId('compact-ai-settings-chip')).toBeTruthy();
        expect(screen.queryByTestId('mode-selector')).toBeNull();
    });

    it('send button is enabled after typing', () => {
        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });
        const btn = screen.getByTestId('new-chat-send-btn') as HTMLButtonElement;
        expect(btn.disabled).toBe(false);
    });

    it('renders mode pill selector with ask mode by default', () => {
        render(<NewChatArea workspaceId="ws-1" />);
        expect(screen.getByTestId('mode-selector')).toBeTruthy();
        expect(screen.getByTestId('mode-pill-ask')).toBeTruthy();
        expect(screen.getByTestId('mode-pill-autopilot')).toBeTruthy();
        expect(screen.queryByTestId('mode-pill-plan')).toBeNull();
        expect(screen.queryByTestId('mode-pill-ralph')).toBeNull();
        expect(screen.queryByTestId('workflow-mode-trigger')).toBeNull();
        expect(screen.queryByTestId('new-chat-ralph-start-from-goal-btn')).toBeNull();
        expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
    });

    it('shows workflow modes in a Workflow submenu when enabled', () => {
        mockRalphEnabled.value = true;
        mockForEachEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);

        expect(screen.getByTestId('mode-pill-ask')).toBeTruthy();
        expect(screen.getByTestId('mode-pill-autopilot')).toBeTruthy();
        expect(screen.queryByTestId('mode-pill-ralph')).toBeNull();
        expect(screen.queryByTestId('mode-pill-for-each')).toBeNull();

        expect(screen.getByTestId('mode-selector').contains(screen.getByTestId('workflow-mode-trigger'))).toBe(true);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));

        expect(screen.getByTestId('workflow-mode-option-ralph').textContent).toContain('Ralph');
        expect(screen.getByTestId('workflow-mode-option-for-each').textContent).toContain('For Each');
    });

    it('shows only the Ralph workflow option when only Ralph is feature-enabled', () => {
        mockRalphEnabled.value = true;
        mockForEachEnabled.value = false;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));

        expect(screen.getByTestId('workflow-mode-option-ralph').textContent).toContain('Ralph');
        expect(screen.queryByTestId('workflow-mode-option-for-each')).toBeNull();
    });

    it('shows only the For Each workflow option when only For Each is feature-enabled', () => {
        mockRalphEnabled.value = false;
        mockForEachEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));

        expect(screen.queryByTestId('workflow-mode-option-ralph')).toBeNull();
        expect(screen.getByTestId('workflow-mode-option-for-each').textContent).toContain('For Each');
    });

    it('shows only the Sentinel workflow option when only Sentinel is feature-enabled', () => {
        mockSentinelEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));

        expect(screen.getByTestId('workflow-mode-option-sentinel').textContent).toContain('Sentinel');
        expect(screen.queryByTestId('workflow-mode-option-ralph')).toBeNull();
        expect(screen.queryByTestId('workflow-mode-option-for-each')).toBeNull();
    });

    it('hides the Sentinel workflow option when the flag is off', () => {
        mockRalphEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));

        expect(screen.queryByTestId('workflow-mode-option-sentinel')).toBeNull();
    });

    it('selects Ralph from the Workflow submenu and preserves the Ralph split submit', () => {
        mockRalphEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        fireEvent.click(screen.getByTestId('workflow-mode-option-ralph'));

        expect(screen.getByTestId('new-chat-ralph-submit-split')).toBeTruthy();
        expect(screen.getByTestId('new-chat-send-btn').textContent).toContain('Grill');
        expect(screen.getByTestId('new-chat-ralph-start-from-goal-btn')).toBeTruthy();
    });

    it('marks the Workflow trigger active and keeps the Ralph composer accent when Ralph is selected', () => {
        mockRalphEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        selectRalphMode();

        const trigger = screen.getByTestId('workflow-mode-trigger');
        expect(trigger.getAttribute('aria-pressed')).toBe('true');
        expect(trigger.getAttribute('data-active')).toBe('true');
        expect(trigger.getAttribute('data-selected-mode')).toBe('ralph');
        expect(trigger.className).toContain('shadow-[inset_0_0_0_1px_#d0d0d0]');
        expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('false');

        const inputBar = screen.getByTestId('chat-input-bar');
        expect(inputBar.className).toContain('border-purple-500');
        expect(inputBar.className).toContain('focus-within:ring-purple-500/30');
    });

    it('updates the Workflow trigger and composer accent for For Each', () => {
        mockForEachEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        fireEvent.click(screen.getByTestId('workflow-mode-option-for-each'));

        const trigger = screen.getByTestId('workflow-mode-trigger');
        expect(trigger.getAttribute('data-selected-mode')).toBe('for-each');
        expect(trigger.className).toContain('shadow-[inset_0_0_0_1px_#d0d0d0]');
        expect(screen.getByTestId('chat-input-bar').className).toContain('border-sky-500');
    });

    it('shows the generic Workflow label on the trigger when no workflow mode is selected', () => {
        mockRalphEnabled.value = true;
        mockForEachEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);

        expect(screen.getByTestId('workflow-mode-trigger').textContent?.trim()).toBe('Workflow');
    });

    it('shows the selected workflow option label on the trigger after selecting Ralph', () => {
        mockRalphEnabled.value = true;
        mockForEachEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        fireEvent.click(screen.getByTestId('workflow-mode-option-ralph'));

        expect(screen.getByTestId('workflow-mode-trigger').textContent?.trim()).toBe('Ralph');
    });

    it('shows the selected workflow option label on the trigger after selecting For Each', () => {
        mockRalphEnabled.value = true;
        mockForEachEnabled.value = true;

        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        fireEvent.click(screen.getByTestId('workflow-mode-option-for-each'));

        expect(screen.getByTestId('workflow-mode-trigger').textContent?.trim()).toBe('For Each');
    });

    it('sends with default ask mode', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'task-ask' } });

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        const body = mockEnqueueTask.mock.calls[0][0];
        expect(body.payload.mode).toBe('ask');
    });

    it('enqueues chat task via cocClient on submit and selects the new task', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'new-task-42' } });

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello world' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        const body = mockEnqueueTask.mock.calls[0][0];
        expect(body.type).toBe('chat');
        expect(body.payload.kind).toBe('chat');
        expect(body.payload.mode).toBe('ask');
        expect(body.payload.prompt).toBe('Hello world');
        expect(body.payload.workingDirectory).toBe('/home/user/repo');
        expect(body.payload.workspaceId).toBe('ws-1');

        expect(mockQueueDispatch).toHaveBeenCalledWith({
            type: 'SELECT_QUEUE_TASK',
            id: 'queue_new-task-42',
            repoId: 'ws-1',
        });
        expect(mockInheritDraftPanelTabs).not.toHaveBeenCalled();
    });

    it('hands the first message to the normal conversation detail before a queue snapshot arrives', async () => {
        const { queueReducer } = await vi.importActual<typeof import('../../../../src/server/spa/client/react/contexts/QueueContext')>(
            '../../../../src/server/spa/client/react/contexts/QueueContext');
        const owner = 'remote:server-a:ws-1';
        registerCloneBaseUrls([{ workspaceId: 'ws-1', serverId: 'server-a', baseUrl: 'https://owner.example' }]);
        history.replaceState(null, '', `#repos/${encodeURIComponent(owner)}/chats`);
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'first-message' } });
        function ChatSurface() {
            const [state, dispatch] = React.useReducer(queueReducer, { selectedTaskIdByRepo: {} } as any);
            mockQueueDispatch.mockImplementation(dispatch);
            return <ChatDetailPane workspaceId="ws-1" sourceSelectionId={owner}
                selectedTaskId={state.selectedTaskIdByRepo[owner] ?? null} selectedTask={null} />;
        }
        render(<ChatSurface />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'First message' } });
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        expect(screen.queryByTestId('new-chat-input')).toBeNull();
        expect(screen.getByTestId('launched-chat-detail').textContent).toBe(`${owner}/queue_first-message`);
        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['ws-1', 'ws-1', 'ask'],
        ['ws-1', 'remote:server-a:ws-1', 'autopilot'],
        ['group-local', 'group-local', 'for-each'],
        ['group-svc', 'remote:server-a:group-svc', 'map-reduce'],
        ['ws-1', 'ws-1', 'ralph'],
    ])('opens the returned conversation from %s under exact owner %s (%s)', async (workspaceId, owner, mode) => {
        mockForEachEnabled.value = true;
        mockMapReduceEnabled.value = true;
        mockRalphEnabled.value = true;
        if (owner.startsWith('remote:')) {
            registerCloneBaseUrls([{ workspaceId, serverId: 'server-a', baseUrl: 'https://owner.example' }]);
        }
        history.replaceState(null, '', `#repos/${encodeURIComponent(owner)}/chats`);
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'exact-task' } });
        render(<NewChatArea workspaceId={workspaceId} sourceSelectionId={owner} />);
        if (mode === 'autopilot') fireEvent.click(screen.getByTestId('mode-pill-autopilot'));
        else if (mode !== 'ask') {
            fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
            fireEvent.click(screen.getByTestId(`workflow-mode-option-${mode}`));
        }
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'First message' } });
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });

        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        expect(mockEnqueueTask.mock.calls[0][0].payload.workspaceId).toBe(workspaceId);
        expect(mockEnqueueBaseUrls).toEqual([owner.startsWith('remote:') ? 'https://owner.example' : undefined]);
        expect(location.hash).toBe(`#repos/${encodeURIComponent(owner)}/chats/queue_exact-task`);
        const action = { type: 'SELECT_QUEUE_TASK', id: 'queue_exact-task', repoId: owner };
        expect(mockQueueDispatch).toHaveBeenCalledWith(action);
        // Replaying the actual router must retain this exact selection even
        // before any queue snapshot or process record reaches the dashboard.
        const resolution = resolveDashboardRoute(location.hash, {
            queueState: { repoQueueMap: {}, repoHistoryMap: {} }, selectedRepoId: owner,
            repoRouteState: {}, repoTabState: {}, isSchedulesInSlide: () => false,
        } as RouteContext);
        expect(resolution.effects).toContainEqual({ kind: 'queue', action });
    });

    it('keeps an explicit remote launch on its owner when another server has the same workspace id', async () => {
        registerCloneBaseUrls([
            { workspaceId: 'ws-1', serverId: 'owner', baseUrl: 'https://owner.example' },
            { workspaceId: 'ws-1', serverId: 'other', baseUrl: 'https://other.example' },
        ]);
        setActiveCloneForRouting('remote:other:ws-1');
        const owner = 'remote:owner:ws-1';
        history.replaceState(null, '', `#repos/${encodeURIComponent(owner)}/chats`);
        render(<NewChatArea workspaceId="ws-1" sourceSelectionId={owner} />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'First message' } });
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        expect(mockEnqueueBaseUrls).toEqual(['https://owner.example']);
        expect(mockQueueDispatch).toHaveBeenCalledWith({ type: 'SELECT_QUEUE_TASK', id: 'queue_default-task', repoId: owner });
        expect(location.hash).toBe(`#repos/${encodeURIComponent(owner)}/chats/queue_default-task`);
    });

    it.each(['page', 'workspace', 'away-and-back', 'owner', 'unmount'])('ignores launch success after %s changes', async change => {
        let finish!: (result: any) => void;
        mockEnqueueTask.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
        const view = render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'First message' } });
        fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        await waitFor(() => expect(mockEnqueueTask).toHaveBeenCalledTimes(1));
        if (change === 'unmount') view.unmount();
        else if (change === 'owner') view.rerender(<NewChatArea workspaceId="ws-1" sourceSelectionId="remote:server-b:ws-1" />);
        else {
            await act(async () => {
                history.replaceState(null, '', change === 'workspace' ? '#repos/ws-2/chats' : '#repos/ws-1/git');
                window.dispatchEvent(new HashChangeEvent('hashchange'));
                if (change === 'away-and-back') {
                    history.replaceState(null, '', '#repos/ws-1/chats');
                    window.dispatchEvent(new HashChangeEvent('hashchange'));
                }
            });
        }
        const hash = location.hash;
        await act(async () => { finish({ task: { id: 'late-task' } }); });
        expect(location.hash).toBe(hash);
        expect(mockQueueDispatch).not.toHaveBeenCalled();
        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        expect(mockDraftStore.clearDraft).not.toHaveBeenCalled();
    });

    it('does not duplicate a pending submission or surface its error on a different page', async () => {
        let fail!: (error: Error) => void;
        mockEnqueueTask.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'First message' } });
        act(() => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });
        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        history.replaceState(null, '', '#repos/ws-2/chats');
        await act(async () => { fail(new Error('Late failure')); });
        expect(location.hash).toBe('#repos/ws-2/chats');
        expect(mockQueueDispatch).not.toHaveBeenCalled();
        expect(screen.queryByTestId('new-chat-error')).toBeNull();
        expect(mockDraftStore.clearDraft).not.toHaveBeenCalled();
    });

    it.each([new Error('Launch failed'), { task: {} }])('retains the draft and route on launch failure or missing identity (%j)', async result => {
        if (result instanceof Error) mockEnqueueTask.mockRejectedValueOnce(result);
        else mockEnqueueTask.mockResolvedValueOnce(result);
        render(<NewChatArea workspaceId="ws-1" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Keep my draft' } });
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        expect(location.hash).toBe('#repos/ws-1/chats');
        expect(mockQueueDispatch).not.toHaveBeenCalled();
        expect(mockDraftStore.clearDraft).not.toHaveBeenCalled();
        expect((screen.getByTestId('new-chat-input') as HTMLInputElement).value).toBe('Keep my draft');
        expect(screen.getByTestId('new-chat-error')).toBeTruthy();
    });

    it('does not submit to the page origin for an unresolved remote owner', async () => {
        render(<NewChatArea workspaceId="ws-1" sourceSelectionId="remote:missing:ws-1" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Keep my draft' } });
        await act(async () => { fireEvent.click(screen.getByTestId('new-chat-send-btn')); });
        expect(mockEnqueueTask).not.toHaveBeenCalled();
        expect(mockQueueDispatch).not.toHaveBeenCalled();
        expect(screen.getByTestId('new-chat-error')).toBeTruthy();
    });

    it('inherits draft panel tabs before selecting a new chat in the matching host scope', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'new-task-42' } });
        render(
            <UnifiedPanelHostProvider host={{ workspaceId: 'ws-1', chatId: null }}>
                <NewChatArea workspaceId="ws-1" />
            </UnifiedPanelHostProvider>,
        );
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Hello world' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockInheritDraftPanelTabs).toHaveBeenCalledWith('ws-1', 'queue_new-task-42');
        expect(mockInheritDraftPanelTabs.mock.invocationCallOrder[0])
            .toBeLessThan(mockQueueDispatch.mock.invocationCallOrder[0]);
    });

    it('does not inherit draft panel tabs when the host belongs to another scope', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'new-task-42' } });
        render(
            <UnifiedPanelHostProvider host={{ workspaceId: 'ws-other', chatId: null }}>
                <NewChatArea workspaceId="ws-1" />
            </UnifiedPanelHostProvider>,
        );
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Hello world' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockInheritDraftPanelTabs).not.toHaveBeenCalled();
        expect(mockQueueDispatch).toHaveBeenCalledWith({
            type: 'SELECT_QUEUE_TASK',
            id: 'queue_new-task-42',
            repoId: 'ws-1',
        });
    });

    it('does not inherit draft panel tabs from a host already showing a chat', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'new-task-42' } });
        render(
            <UnifiedPanelHostProvider host={{ workspaceId: 'ws-1', chatId: 'existing-chat' }}>
                <NewChatArea workspaceId="ws-1" />
            </UnifiedPanelHostProvider>,
        );
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Hello world' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockInheritDraftPanelTabs).not.toHaveBeenCalled();
        expect(mockQueueDispatch).toHaveBeenCalled();
    });

    // AC-03 (remote-server repo groups): a chat started from a REMOTE group's
    // view must be enqueued on the server that owns the group, so that server's
    // resolveRepoGroupChatContext can inject the member paths (which only exist
    // there). Routing comes entirely from the clone registry entry the remote
    // workspace aggregation writes for the `group-*` id — no group-specific code.
    it('enqueues a remote group chat on the group\'s own server', async () => {
        registerCloneBaseUrls([
            { workspaceId: 'group-svc', baseUrl: 'http://127.0.0.1:4000', serverId: 'srv-1' },
        ]);
        mockAppState.workspaces = [
            { id: 'ws-1', rootPath: '/home/user/repo' },
            { id: 'group-svc', name: 'Services' },
        ];
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'remote-task-1' } });

        render(<NewChatArea workspaceId="group-svc" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'list the repos' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
        expect(mockEnqueueBaseUrls).toEqual(['http://127.0.0.1:4000']);
        expect(mockEnqueueTask.mock.calls[0][0].payload.workspaceId).toBe('group-svc');
    });

    it('enqueues a local group chat on the page origin', async () => {
        mockAppState.workspaces = [{ id: 'group-local', name: 'Local group' }];
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'local-task-1' } });

        render(<NewChatArea workspaceId="group-local" />);
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'hello' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockEnqueueBaseUrls).toEqual([undefined]);
    });

    it('shows error when enqueue fails', async () => {
        mockEnqueueTask.mockRejectedValueOnce(new Error('Internal Server Error'));

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'test message' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(screen.getByTestId('new-chat-error')).toBeTruthy();
        expect(screen.getByTestId('new-chat-error').textContent).toBe('Internal Server Error');
    });

    it('shows error when enqueue throws', async () => {
        mockEnqueueTask.mockRejectedValueOnce(new Error('Network failure'));

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'test' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(screen.getByTestId('new-chat-error').textContent).toBe('Network failure');
    });

    it('does not send when input is only whitespace', async () => {
        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: '   ' } });

        // Button should still be disabled since trim() is empty
        const btn = screen.getByTestId('new-chat-send-btn') as HTMLButtonElement;
        expect(btn.disabled).toBe(true);
    });

    it('shows Stop button while sending', async () => {
        let resolvePost: (v: any) => void;
        mockEnqueueTask.mockReturnValueOnce(new Promise(r => { resolvePost = r; }));

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        // Start sending but don't resolve yet
        act(() => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        await waitFor(() => {
            expect(screen.getByTestId('new-chat-stop-btn')).toBeTruthy();
            expect(screen.queryByTestId('new-chat-send-btn')).toBeNull();
        });

        await act(async () => {
            resolvePost!({ task: { id: 'done' } });
        });

        expect(screen.getByTestId('new-chat-send-btn')).toBeTruthy();
        expect(screen.queryByTestId('new-chat-stop-btn')).toBeNull();
    });

    it('Enter key triggers send', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'enter-task' } });

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        await act(async () => {
            fireEvent.keyDown(input, { key: 'Enter' });
        });

        expect(mockEnqueueTask).toHaveBeenCalledTimes(1);
    });

    it('Shift+Enter does not trigger send', async () => {
        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });

        expect(mockEnqueueTask).not.toHaveBeenCalled();
    });

    it('handles missing workspace gracefully (no workingDirectory)', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'no-ws-task' } });
        mockAppState.workspaces = [];

        render(<NewChatArea workspaceId="ws-unknown" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        const body = mockEnqueueTask.mock.calls[0][0];
        expect(body.payload.workingDirectory).toBeUndefined();
    });

    it('dispatches UPDATE_ONBOARDING with hasUsedChat after successful send', async () => {
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'task-1' } });

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockAppDispatch).toHaveBeenCalledWith({
            type: 'UPDATE_ONBOARDING',
            payload: { hasUsedChat: true },
        });
    });

    it('does not dispatch UPDATE_ONBOARDING if hasUsedChat is already true', async () => {
        mockAppState.onboardingProgress = { hasUsedChat: true };
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'task-2' } });

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockAppDispatch).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'UPDATE_ONBOARDING' }),
        );
    });

    it('does not dispatch UPDATE_ONBOARDING when enqueue fails', async () => {
        mockEnqueueTask.mockRejectedValueOnce(new Error('Server error'));

        render(<NewChatArea workspaceId="ws-1" />);
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'Hello' } });

        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });

        expect(mockAppDispatch).not.toHaveBeenCalled();
    });

    describe('session context drops', () => {
        it('keeps the shared cap when member commits and session pointers arrive in one seed batch', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            const sessions = [1, 2, 3].map(i => makeSessionPayload({ sourceProcessId: `source-${i}` }));
            pushNewChatSeedContext([
                ...sessions, makeCommitPayload({ sourceWorkspaceId: 'ws-member', sourceRoutingRef: null }),
            ], 'ws-1');
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(screen.getByTestId('new-chat-session-context-error').textContent).toContain('up to 3'));
            expect(screen.getAllByTestId(/^attached-(session|commit)-context-chip$/)).toHaveLength(3);
        });

        it.each([false, true])('consumes group-targeted member commit seeds with exact-source deduplication and the shared cap (remote=%s)', async remote => {
            mockSessionContextAttachmentsEnabled.value = true;
            const groupId = 'group-team';
            const memberId = 'ws-member';
            const owner = remote ? `remote:server-a:${groupId}` : groupId;
            const sourceRoutingRef = remote ? `remote:server-a:${memberId}` : null;
            if (remote) registerCloneBaseUrls([groupId, memberId].map(workspaceId => ({
                workspaceId, serverId: 'server-a', baseUrl: 'https://a.example',
            })));
            const payload = makeCommitPayload({ sourceWorkspaceId: memberId, sourceRoutingRef });
            const others = [1, 2, 3].map(i => ({ ...payload, commitHash: `${payload.commitHash}${i}` }));
            pushNewChatSeedContext([payload, payload, ...others], owner);
            render(<NewChatArea workspaceId={groupId} sourceSelectionId={owner} />);
            await waitFor(() => expect(screen.getAllByTestId('attached-commit-context-chip')).toHaveLength(3));
            expect(screen.getByTestId('new-chat-session-context-error').textContent).toContain('up to 3');
            expect(peekNewChatSeedContext()).toEqual([]);
        });

        it.each([false, true])('sends member commit pointers from a group-owned initial composer (remote=%s)', async remote => {
            mockSessionContextAttachmentsEnabled.value = true;
            const groupId = 'group-team';
            const memberId = 'ws-member';
            const owner = remote ? `remote:server-a:${groupId}` : groupId;
            const sourceRoutingRef = remote ? `remote:server-a:${memberId}` : null;
            if (remote) registerCloneBaseUrls([groupId, memberId].map(workspaceId => ({
                workspaceId, serverId: 'server-a', baseUrl: 'https://a.example',
            })));
            const onSubmit = vi.fn().mockResolvedValue('created-chat');
            render(<InitialChatComposer workspaceId={groupId} sourceSelectionId={owner} onSubmit={onSubmit} />);
            const payload = makeCommitPayload({ sourceWorkspaceId: memberId, sourceRoutingRef, sourceWorkspaceName: 'Member repository' });
            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(payload, POINTER_CONTEXT_DRAG_MIME),
            });
            expect(screen.getByTestId('attached-commit-context-chip').textContent).toContain(memberId);
            expect(screen.getByTestId('attached-commit-context-chip').textContent).toContain('Member repository');
            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(payload, POINTER_CONTEXT_DRAG_MIME),
            });
            expect(screen.getByTestId('new-chat-session-context-error').textContent).toContain('already attached');
            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Review the member commit' } });
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
            const submission = onSubmit.mock.calls[0][0];
            expect(submission.workspaceId).toBe(groupId);
            expect(submission.prompt).toContain(`workspace_id="${memberId}"`);
            if (remote) expect(submission.prompt).toContain(`source_routing_ref="${sourceRoutingRef}"`);
            expect(submission.prompt).not.toContain(`workspace_id="${groupId}"`);
            await waitFor(() => expect(screen.queryByTestId('attached-commit-context-chip')).toBeNull());
        });

        it('creates a removable session chip when the feature and retrieval tool are enabled', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(makeSessionPayload()),
            });

            const chip = screen.getByTestId('attached-session-context-chip');
            expect(chip.textContent).toContain('Source chat');
            expect(chip.textContent).toContain('completed');
            expect(chip.textContent).toContain('source-p…3456');

            fireEvent.click(screen.getByTestId('attached-context-remove'));
            expect(screen.queryByTestId('attached-session-context-chip')).toBeNull();
        });

        it('highlights the composer with copy semantics while dragging supported context', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));

            const dataTransfer = makeSessionDataTransfer(makeSessionPayload());
            fireEvent.dragEnter(screen.getByTestId('chat-input-stack'), { dataTransfer });

            expect(dataTransfer.dropEffect).toBe('copy');
            expect(screen.getByTestId('session-context-drop-hint').textContent).toBe('Drop to copy context');
            expect(screen.getByTestId('chat-input-bar').className).toContain('ring-[#0078d4]/60');

            fireEvent.drop(screen.getByTestId('chat-input-stack'), { dataTransfer });
            expect(screen.queryByTestId('session-context-drop-hint')).toBeNull();
        });

        it('shows inline feedback for unsupported composer drops', () => {
            mockSessionContextAttachmentsEnabled.value = true;
            render(<NewChatArea workspaceId="ws-1" />);

            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeUnsupportedDataTransfer(),
            });

            expect(screen.getByTestId('new-chat-session-context-error').textContent).toBe(
                'Drop a supported CoC context item from this workspace to attach it as context.',
            );
            expect(screen.queryByTestId('attached-session-context-chip')).toBeNull();
        });

        it('creates a removable Ralph group chip when the feature and retrieval tool are enabled', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(makeRalphPayload(), RALPH_SESSION_CONTEXT_DRAG_MIME),
            });

            const chip = screen.getByTestId('attached-ralph-context-chip');
            expect(chip.textContent).toContain('RALPH');
            expect(chip.textContent).toContain('Ralph source - 2 iter');
            expect(chip.textContent).toContain('executing/running');
            expect(chip.textContent).toContain('3 processes');
            expect(chip.textContent).toContain('2 iterations');
            expect(chip.textContent).toContain('ralph-se…0001');

            fireEvent.click(screen.getByTestId('attached-context-remove'));
            expect(screen.queryByTestId('attached-ralph-context-chip')).toBeNull();
        });

        it('shows a clear error for duplicate Ralph group drops', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            const dataTransfer = makeSessionDataTransfer(makeRalphPayload(), RALPH_SESSION_CONTEXT_DRAG_MIME);
            fireEvent.drop(screen.getByTestId('chat-input-stack'), { dataTransfer });
            fireEvent.drop(screen.getByTestId('chat-input-stack'), { dataTransfer });

            expect(screen.getByTestId('new-chat-session-context-error').textContent).toBe(
                'This Ralph session is already attached to the message.',
            );
            expect(screen.getAllByTestId('attached-ralph-context-chip')).toHaveLength(1);
        });

        it('shows a clear error for cross-workspace session drops', () => {
            mockSessionContextAttachmentsEnabled.value = true;
            render(<NewChatArea workspaceId="ws-1" />);

            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(makeSessionPayload({ sourceWorkspaceId: 'ws-other' })),
            });

            expect(screen.getByTestId('new-chat-session-context-error').textContent).toBe(
                'Only context from the active workspace can be attached.',
            );
            expect(screen.queryByTestId('attached-session-context-chip')).toBeNull();
        });

        it('shows a clear error when conversation retrieval is disabled', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            mockGetLlmToolsConfig.mockResolvedValueOnce({
                tools: [{ name: 'get_conversation', label: 'Get Conversation', description: '', enabledByDefault: true }],
                disabledLlmTools: ['get_conversation'],
                conversationRetrievalAvailable: true,
            });
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(makeSessionPayload()),
            });

            expect(screen.getByTestId('new-chat-session-context-error').textContent).toBe(
                'Conversation retrieval is not available for this chat.',
            );
        });

        it('blocks sending a previously attached session when the feature is disabled before submit', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            const { rerender } = render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(makeSessionPayload()),
            });
            expect(screen.getByTestId('attached-session-context-chip')).toBeTruthy();

            mockSessionContextAttachmentsEnabled.value = false;
            rerender(<NewChatArea workspaceId="ws-1" />);
            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Use this context' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(mockEnqueueTask).not.toHaveBeenCalled();
            expect(screen.getByTestId('new-chat-session-context-error').textContent).toBe(
                'Session context attachments are disabled.',
            );
        });
    });

    describe('model command in new chat', () => {
        it('shows the active model name on the picker chip when modelOverride is set', () => {
            mockModelCommand.modelOverride = 'gpt-5.4';
            render(<NewChatArea workspaceId="ws-1" />);
            const chip = screen.getByTestId('model-picker-chip');
            expect(chip.textContent).toContain('gpt-5.4');
            // The standalone "new-chat-model-badge" is gone — the chip is the
            // single source of truth for the active model.
            expect(screen.queryByTestId('new-chat-model-badge')).toBeNull();
        });

        it('drops the inline ✕ in favour of a chevron — matches AgentSelectorChip', () => {
            mockModelCommand.modelOverride = 'gpt-5.4';
            render(<NewChatArea workspaceId="ws-1" />);
            const chip = screen.getByTestId('model-picker-chip');
            expect(chip).toBeTruthy();
            expect(screen.queryByTestId('model-picker-chip-clear')).toBeNull();
        });

        it('does not render a separate model badge when modelOverride is null', () => {
            mockModelCommand.modelOverride = null;
            render(<NewChatArea workspaceId="ws-1" />);
            expect(screen.queryByTestId('new-chat-model-badge')).toBeNull();
            // The inline ✕ clear is gone in either state — clearing happens
            // via the "Use default" entry in the dropdown menu.
            expect(screen.queryByTestId('model-picker-chip-clear')).toBeNull();
        });

        it('includes model in payload when modelOverride is set', async () => {
            mockModelCommand.modelOverride = 'claude-sonnet-4.6';
            mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'model-task' } });

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            const body = mockEnqueueTask.mock.calls[0][0];
            expect(body.payload.model).toBe('claude-sonnet-4.6');
        });

        it('does not include model in payload when modelOverride is null', async () => {
            mockModelCommand.modelOverride = null;
            mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'no-model-task' } });

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            const body = mockEnqueueTask.mock.calls[0][0];
            expect(body.payload.model).toBeUndefined();
        });

        it('placeholder mentions slash commands', () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            expect(input.placeholder).toContain('type / for commands');
        });

        it('shows default model label on chip when no override is set', () => {
            mockModelCommand.modelOverride = null;
            mockDefaultModelResult.effectiveModel = 'claude-opus-4.7';
            mockDefaultModelResult.effectiveModelName = 'Claude Opus 4.7';
            render(<NewChatArea workspaceId="ws-1" />);
            const chip = screen.getByTestId('model-picker-chip');
            expect(chip.textContent).toContain('Claude Opus 4.7');
            // The inline ✕ clear is gone entirely now (mirrors the agent
            // provider chip). Override is cleared via the dropdown menu's
            // "Use default" entry.
            expect(screen.queryByTestId('model-picker-chip-clear')).toBeNull();
        });

        it('shows override model over default model', () => {
            mockModelCommand.modelOverride = 'gpt-5.4';
            mockDefaultModelResult.effectiveModel = 'claude-opus-4.7';
            mockDefaultModelResult.effectiveModelName = 'Claude Opus 4.7';
            render(<NewChatArea workspaceId="ws-1" />);
            const chip = screen.getByTestId('model-picker-chip');
            expect(chip.textContent).toContain('gpt-5.4');
            expect(chip.textContent).not.toContain('Claude Opus 4.7');
        });

        it('shows "model" as fallback when no override and no default', () => {
            mockModelCommand.modelOverride = null;
            mockDefaultModelResult.effectiveModel = undefined;
            mockDefaultModelResult.effectiveModelName = undefined;
            render(<NewChatArea workspaceId="ws-1" />);
            const chip = screen.getByTestId('model-picker-chip');
            expect(chip.textContent).toContain('model');
        });

        it('chip tooltip indicates the default model when no override is set', () => {
            mockModelCommand.modelOverride = null;
            mockDefaultModelResult.effectiveModel = 'gpt-5.5';
            mockDefaultModelResult.effectiveModelName = 'GPT-5.5';
            render(<NewChatArea workspaceId="ws-1" />);
            const chip = screen.getByTestId('model-picker-chip');
            expect(chip.getAttribute('title')).toBe('Default: GPT-5.5 (click to override)');
        });
    });

    describe('mode selector', () => {
        it('mode pill selector lives inside the toolbar, before the model picker chip', () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const toolbar = screen.getByTestId('chat-input-toolbar');
            const selector = within(toolbar).getByTestId('mode-selector');
            const chip = within(toolbar).getByTestId('model-picker-chip');
            expect(selector).toBeTruthy();
            // Selector must come BEFORE the model picker chip in DOM order.
            const pos = selector.compareDocumentPosition(chip);
            // 4 = DOCUMENT_POSITION_FOLLOWING bit
            expect(pos & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        });

        it('clicking a pill switches the active mode', () => {
            render(<NewChatArea workspaceId="ws-1" />);
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
            fireEvent.click(screen.getByTestId('mode-pill-autopilot'));
            expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('true');
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('false');
        });

        it('sends selected mode in payload after clicking a pill', async () => {
            mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'mode-task' } });

            render(<NewChatArea workspaceId="ws-1" />);
            fireEvent.click(screen.getByTestId('mode-pill-autopilot'));

            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Do stuff' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            const body = mockEnqueueTask.mock.calls[0][0];
            expect(body.payload.mode).toBe('autopilot');
        });

        it('Shift+Tab keyboard shortcut still cycles mode', () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');

            fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
            expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('true');
        });

        it('Shift+Tab cycles into enabled workflow modes using the visible mode list', () => {
            mockRalphEnabled.value = true;

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;

            fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
            expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('true');

            fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
            expect(screen.getByTestId('workflow-mode-trigger').getAttribute('data-selected-mode')).toBe('ralph');
            expect(screen.getByTestId('chat-input-bar').className).toContain('border-purple-500');
        });
    });

    describe('compact AI settings layout', () => {
        function renderCompactComposer(onSubmit = vi.fn().mockResolvedValue(null)) {
            return render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    testIdPrefix="lens-chat"
                    enableRalphDirectGoal={false}
                    settingsLayout="compact"
                />,
            );
        }

        it('renders one settings chip and only slash, attach, and send as compact toolbar actions', () => {
            mockDefaultModelResult.effectiveModel = 'gpt-5.4';
            mockDefaultModelResult.effectiveModelName = 'GPT-5.4';

            renderCompactComposer();

            expect(screen.getByTestId('compact-ai-settings-chip')).toBeTruthy();
            expect(screen.getByTestId('compact-ai-settings-label').textContent).toBe('Copilot · Ask · Auto');
            expect(screen.getByTestId('compact-ai-settings-label').textContent).not.toContain('GPT-5.4');
            expect(screen.queryByTestId('agent-selector-chip-btn')).toBeNull();
            expect(screen.queryByTestId('mode-selector')).toBeNull();
            expect(screen.queryByTestId('model-picker-chip')).toBeNull();
            expect(screen.queryByTestId('effort-pill-selector')).toBeNull();
            expect(screen.queryByTestId('chat-toolbar-mention-btn')).toBeNull();
            expect(screen.getByTestId('chat-toolbar-slash-btn')).toBeTruthy();
            expect(screen.getByTestId('lens-chat-attach-btn')).toBeTruthy();
            expect(screen.getByTestId('lens-chat-send-btn')).toBeTruthy();

            const toolbar = screen.getByTestId('chat-input-toolbar');
            const chip = within(toolbar).getByTestId('compact-ai-settings-chip');
            const attach = within(toolbar).getByTestId('lens-chat-attach-btn');
            const slash = within(toolbar).getByTestId('chat-toolbar-slash-btn');
            const send = within(toolbar).getByTestId('lens-chat-send-btn');
            expect(chip.compareDocumentPosition(attach) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(attach.compareDocumentPosition(slash) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(slash.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        });

        it('opens an editor with provider, mode/workflow, model, and effort controls', () => {
            mockRalphEnabled.value = true;
            mockDefaultModelResult.effectiveModel = 'gpt-5.4';
            mockDefaultModelResult.effectiveModelName = 'GPT-5.4';

            renderCompactComposer();

            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            expect(screen.getByTestId('compact-ai-settings-editor')).toBeTruthy();
            expect(screen.getByTestId('compact-ai-settings-provider-control')).toBeTruthy();
            expect(screen.getByTestId('compact-ai-settings-mode-control')).toBeTruthy();
            expect(screen.getByTestId('compact-ai-settings-model-control')).toBeTruthy();
            expect(screen.getByTestId('compact-ai-settings-effort-control')).toBeTruthy();
            expect(screen.getByTestId('agent-selector-chip-btn')).toBeTruthy();
            expect(screen.getByTestId('mode-pill-ask')).toBeTruthy();
            expect(screen.getByTestId('workflow-mode-trigger')).toBeTruthy();
            expect(screen.getByTestId('model-picker-chip').textContent).toContain('GPT-5.4');
            expect(screen.getByTestId('effort-pill-selector')).toBeTruthy();
        });

        it('hides the model control in the editor when effort-tier mode is active (tier supplies the model)', async () => {
            // Concrete provider + effortLevels flag on + provider has tiers → effort-tier mode.
            mockEffortLevelsEnabled.value = true;
            mockEffortTiers.value = {
                low: { model: 'gpt-5-mini', reasoningEffort: 'low' },
                medium: { model: 'gpt-5.4', reasoningEffort: 'medium' },
                high: { model: 'gpt-5.4', reasoningEffort: 'high' },
            };
            mockDefaultModelResult.effectiveModel = 'gpt-5.4';
            mockDefaultModelResult.effectiveModelName = 'GPT-5.4';

            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            // Tier selector replaces the legacy model picker once tiers load.
            await waitFor(() => {
                expect(screen.getByTestId('effort-tier-selector')).toBeTruthy();
            });
            expect(screen.queryByTestId('compact-ai-settings-model-control')).toBeNull();
            expect(screen.queryByTestId('model-picker-chip')).toBeNull();
            // Effort control stays — it now hosts the tier selector.
            expect(screen.getByTestId('compact-ai-settings-effort-control')).toBeTruthy();
        });

        it('opens tier configuration from compact settings and preserves the draft and selection', async () => {
            mockEffortLevelsEnabled.value = true;
            mockEffortTiers.value = { medium: { model: 'gpt-5.4', reasoningEffort: 'medium' } };
            const submit = vi.fn();
            renderCompactComposer(submit);
            const input = screen.getByTestId('lens-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Keep this draft' } });
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));
            await screen.findByTestId('effort-tier-trigger-btn');
            const selected = screen.getByTestId('effort-tier-selector').getAttribute('data-tier-value');
            fireEvent.click(screen.getByTestId('effort-tier-trigger-btn'));
            fireEvent.click(screen.getByTestId('effort-tier-configure'));
            expect(window.location.hash).toBe('#admin/agents?section=effort-tiers&provider=copilot');
            expect(input.value).toBe('Keep this draft');
            expect(screen.getByTestId('effort-tier-selector')).toHaveAttribute('data-tier-value', selected);
            expect(submit).not.toHaveBeenCalled();
        });

        it('submits an exact custom model instead of the tier, and a tier pick clears it', async () => {
            mockEffortLevelsEnabled.value = true;
            mockEffortTiers.value = {
                low: { model: 'gpt-5-mini', reasoningEffort: 'low' },
                medium: { model: 'gpt-5.4', reasoningEffort: 'medium' },
            };
            const submit = vi.fn().mockResolvedValue(null);
            renderCompactComposer(submit);
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));
            fireEvent.click(await screen.findByTestId('effort-tier-trigger-btn'));
            fireEvent.click(screen.getByTestId('effort-tier-custom'));
            // The provider's own catalog feeds the model list.
            const select = screen.getByTestId('effort-tier-custom-model') as HTMLSelectElement;
            expect(Array.from(select.options).map(o => o.value)).toEqual(['gpt-5.4', 'claude-sonnet-4.6']);
            fireEvent.change(select, { target: { value: 'claude-sonnet-4.6' } });
            fireEvent.click(screen.getByTestId('effort-tier-custom-apply'));
            expect(screen.getByTestId('effort-tier-label').textContent).toBe('✎ Claude Sonnet 4.6 · Auto');

            fireEvent.change(screen.getByTestId('lens-chat-input'), { target: { value: 'Use the custom model' } });
            await act(async () => { fireEvent.click(screen.getByTestId('lens-chat-send-btn')); });
            await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
            const submission = submit.mock.calls[0][0];
            expect(submission.model).toBe('claude-sonnet-4.6');
            expect(submission.reasoningEffort).toBeUndefined();
            expect(submission.config).toEqual({ customModelEffort: true });

            if (!screen.queryByTestId('effort-tier-trigger-btn')) fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));
            fireEvent.click(screen.getByTestId('effort-tier-trigger-btn'));
            fireEvent.click(screen.getByTestId('effort-tier-option-low'));
            expect(screen.getByTestId('effort-tier-trigger-btn').getAttribute('data-custom')).toBeNull();
            expect(screen.getByTestId('effort-tier-label').textContent).toContain('Low');
        });

        it('lays out the provider and effort controls in a shared flex row', () => {
            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            const provider = screen.getByTestId('compact-ai-settings-provider-control');
            const effort = screen.getByTestId('compact-ai-settings-effort-control');
            const mode = screen.getByTestId('compact-ai-settings-mode-control');

            // Provider and effort share a parent row; mode sits on its own row.
            expect(provider.parentElement).toBe(effort.parentElement);
            expect(provider.parentElement).not.toBe(mode.parentElement);
            expect(provider.parentElement?.className).toContain('flex');
        });

        it('anchors the compact settings editor as a popover when the composer can fit it', () => {
            vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);

            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            const editor = screen.getByTestId('compact-ai-settings-editor');
            expect(editor.getAttribute('data-placement')).toBe('popover');
            expect(editor.className).toContain('absolute');
            expect(editor.className).not.toContain('fixed');
        });

        it('keeps every effort tier visible when its menu extends above the anchored editor', async () => {
            vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(420);
            mockEffortLevelsEnabled.value = true;
            mockEffortTiers.value = {
                'very-low': { model: 'gpt-5.4-mini', reasoningEffort: 'low' },
                low: { model: 'gpt-5-mini', reasoningEffort: 'low' },
                medium: { model: 'gpt-5.4', reasoningEffort: 'medium' },
                high: { model: 'gpt-5.4', reasoningEffort: 'high' },
            };

            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            await waitFor(() => {
                expect(screen.getByTestId('effort-tier-selector')).toBeTruthy();
            });
            fireEvent.click(screen.getByTestId('effort-tier-trigger-btn'));

            const editor = screen.getByTestId('compact-ai-settings-editor');
            expect(editor.getAttribute('data-placement')).toBe('popover');
            expect(editor.className).toContain('overflow-visible');
            expect(editor.className).not.toContain('overflow-y-auto');
            expect(screen.getAllByRole('option').map(option => option.firstElementChild?.textContent)).toEqual([
                'Very Low',
                'Low',
                'Medium',
                'High',
            ]);
        });

        it('uses a bottom-sheet compact settings editor when the composer is too narrow for the popover', async () => {
            vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(340);

            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            await waitFor(() => {
                const editor = screen.getByTestId('compact-ai-settings-editor');
                expect(editor.getAttribute('data-placement')).toBe('sheet');
                expect(editor.className).toContain('fixed');
                expect(editor.className).not.toContain('absolute');
                expect(editor.className).toContain('overflow-y-auto');
                expect(editor.className).not.toContain('overflow-visible');
            });
        });

        it('updates the chip label when provider, workflow mode, or effort changes', async () => {
            mockRalphEnabled.value = true;
            mockAgentProvidersResponse.providers = [
                { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
                { id: 'codex', label: 'Codex', enabled: true, available: true },
                { id: 'claude', label: 'Claude', enabled: false, available: false, reason: 'Claude Code not installed' },
            ];

            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            await waitFor(() => {
                expect((screen.getByTestId('agent-selector-chip-btn') as HTMLButtonElement).disabled).toBe(false);
            });

            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            fireEvent.click(screen.getByTestId('agent-option-codex'));
            fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
            fireEvent.click(screen.getByTestId('workflow-mode-option-ralph'));
            fireEvent.click(screen.getByTestId('effort-pill-trigger-btn'));
            fireEvent.click(screen.getByTestId('effort-pill-option-high'));

            expect(screen.getByTestId('compact-ai-settings-label').textContent).toBe('Codex · Ralph · High');
        });

        it('keeps the compact editor open and applies a provider picked from the portaled menu', async () => {
            mockAgentProvidersResponse.providers = [
                { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
                { id: 'codex', label: 'Codex', enabled: true, available: true },
            ];

            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));
            await waitFor(() => {
                expect((screen.getByTestId('agent-selector-chip-btn') as HTMLButtonElement).disabled).toBe(false);
            });

            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            const option = screen.getByTestId('agent-option-codex');
            expect(screen.getByTestId('compact-ai-settings-editor').contains(option)).toBe(false);
            // A real click starts with mousedown, which reaches the editor's
            // outside-click handler before the option's click fires.
            fireEvent.mouseDown(option);
            expect(screen.getByTestId('compact-ai-settings-editor')).toBeTruthy();
            fireEvent.click(screen.getByTestId('agent-option-codex'));

            expect(screen.getByTestId('compact-ai-settings-label').textContent).toMatch(/^Codex · /);
            expect(screen.getByTestId('compact-ai-settings-editor')).toBeTruthy();
        });

        it('still closes the compact editor on a press outside it', async () => {
            renderCompactComposer();
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));
            expect(screen.getByTestId('compact-ai-settings-editor')).toBeTruthy();

            fireEvent.mouseDown(document.body);

            expect(screen.queryByTestId('compact-ai-settings-editor')).toBeNull();
        });

        it('submits AI settings selected from the compact editor', async () => {
            mockRalphEnabled.value = true;
            mockModelCommand.modelOverride = 'claude-sonnet-4.6';
            mockAgentProvidersResponse.providers = [
                { id: 'copilot', label: 'Copilot', enabled: true, available: true, locked: true },
                { id: 'codex', label: 'Codex', enabled: true, available: true },
                { id: 'claude', label: 'Claude', enabled: false, available: false, reason: 'Claude Code not installed' },
            ];
            const onSubmit = vi.fn().mockResolvedValue(null);

            renderCompactComposer(onSubmit);
            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            await waitFor(() => {
                expect((screen.getByTestId('agent-selector-chip-btn') as HTMLButtonElement).disabled).toBe(false);
            });

            fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            fireEvent.click(screen.getByTestId('agent-option-codex'));
            fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
            fireEvent.click(screen.getByTestId('workflow-mode-option-ralph'));
            fireEvent.click(screen.getByTestId('effort-pill-trigger-btn'));
            fireEvent.click(screen.getByTestId('effort-pill-option-high'));

            fireEvent.change(screen.getByTestId('lens-chat-input'), { target: { value: 'Review this compact lens' } });
            await act(async () => {
                fireEvent.click(screen.getByTestId('lens-chat-send-btn'));
            });

            expect(onSubmit).toHaveBeenCalledTimes(1);
            const submission = onSubmit.mock.calls[0][0];
            expect(submission).toEqual(expect.objectContaining({
                mode: 'ask',
                workspaceId: 'ws-1',
                provider: 'codex',
                model: 'claude-sonnet-4.6',
                reasoningEffort: 'high',
            }));
            expect(submission.prompt).toContain('Review this compact lens');
            expect(submission.context).toEqual(expect.objectContaining({
                skills: ['grill-me'],
                ralph: expect.objectContaining({ phase: 'grilling' }),
            }));
        });
    });

    describe('inline ghost-text autocomplete', () => {
        it('Tab accepts the ghost-text completion into the input', () => {
            mockAutocomplete.completion = 'world';
            mockAutocomplete.accept = vi.fn(() => 'Hello world');

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello ' } });
            fireEvent.keyDown(input, { key: 'Tab' });

            expect(mockAutocomplete.accept).toHaveBeenCalled();
            expect(mockAutocomplete.dismiss).toHaveBeenCalled();
            expect(input.value).toBe('Hello world');
        });

        it('Escape dismisses an active ghost-text completion', () => {
            mockAutocomplete.completion = 'world';

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello ' } });
            fireEvent.keyDown(input, { key: 'Escape' });

            expect(mockAutocomplete.dismiss).toHaveBeenCalled();
        });

        it('Tab without an active completion does not call accept', () => {
            mockAutocomplete.completion = '';

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.keyDown(input, { key: 'Tab' });

            expect(mockAutocomplete.accept).not.toHaveBeenCalled();
        });
    });

    describe('English word hint', () => {
        async function typeHint(input: HTMLInputElement, text: string, expected: string) {
            fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
            await waitFor(() => expect(input.getAttribute('data-ghost')).toBe(expected));
        }

        it('shows the word hint when the server completion is empty', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            await typeHint(input, 'see you tomo', 'rrow');
        });

        it('Tab accepts the word hint', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            await typeHint(input, 'see you tomo', 'rrow');
            fireEvent.keyDown(input, { key: 'Tab' });
            expect(input.value).toBe('see you tomorrow');
        });

        it('Escape dismisses the word hint', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            await typeHint(input, 'see you tomo', 'rrow');
            fireEvent.keyDown(input, { key: 'Escape' });
            expect(input.getAttribute('data-ghost')).toBe('');
            expect(mockAutocomplete.dismiss).toHaveBeenCalled();
        });

        it('prefers the server completion when both exist', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            await typeHint(input, 'see you tomo', 'rrow');
            mockAutocomplete.completion = 'row at noon';
            mockAutocomplete.accept = vi.fn(() => 'see you tomorrow at noon');
            await typeHint(input, 'see you tomor', 'row at noon');
            fireEvent.keyDown(input, { key: 'Tab' });
            expect(input.value).toBe('see you tomorrow at noon');
        });

        it('hides the word hint while the model menu is open', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            await typeHint(input, 'see you tomo', 'rrow');
            mockModelCommand.modelMenuVisible = true;
            await typeHint(input, 'see you tomor', '');
        });
    });

    describe('prompt history navigation', () => {
        it('forwards ArrowUp to the prompt-history hook', () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.keyDown(input, { key: 'ArrowUp' });
            expect(mockHistory.handleKeyDown).toHaveBeenCalled();
            const arg = mockHistory.handleKeyDown.mock.calls[0][0];
            expect(arg.key).toBe('ArrowUp');
        });

        it('forwards ArrowDown to the prompt-history hook', () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.keyDown(input, { key: 'ArrowDown' });
            expect(mockHistory.handleKeyDown).toHaveBeenCalled();
            const arg = mockHistory.handleKeyDown.mock.calls[0][0];
            expect(arg.key).toBe('ArrowDown');
        });

        it('does not invoke history when ghost-text Tab is consumed first', () => {
            mockAutocomplete.completion = 'world';
            mockAutocomplete.accept = vi.fn(() => 'Hello world');

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello ' } });
            fireEvent.keyDown(input, { key: 'Tab' });

            expect(mockAutocomplete.accept).toHaveBeenCalled();
            // Tab is not an arrow key — history should never have seen it.
            const arrowCalls = mockHistory.handleKeyDown.mock.calls.filter(
                (c: any[]) => c[0]?.key === 'ArrowUp' || c[0]?.key === 'ArrowDown',
            );
            expect(arrowCalls).toHaveLength(0);
        });

        it('skips Enter handling when history consumes the event (defensive)', () => {
            // History never consumes Enter, but verify that when handleKeyDown
            // reports true, the Enter branch is not executed (no enqueue call).
            mockHistory.handleKeyDown = vi.fn((e: any) => e.key === 'Enter');

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello' } });
            fireEvent.keyDown(input, { key: 'Enter' });

            expect(mockEnqueueTask).not.toHaveBeenCalled();
        });
    });

    describe('draft persistence (localStorage)', () => {
        it('restores legacy plan draft mode as Ask on mount', () => {
            mockDraftStore.getDraft.mockReturnValue({
                text: 'saved message',
                mode: 'plan',
                updatedAt: Date.now(),
            });

            render(<NewChatArea workspaceId="ws-1" />);

            expect(mockDraftStore.getDraft).toHaveBeenCalledWith('new-chat:ws-1');
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
            expect(screen.queryByTestId('mode-pill-plan')).toBeNull();
            // The RichTextInput mock sets internal value via setValue — the
            // component called setInput('saved message') so later interactions
            // will see it. We can verify the draft was read.
            expect(mockDraftStore.getDraft).toHaveBeenCalled();
        });

        it('falls back to Ask when a saved workflow draft is no longer feature-enabled', () => {
            mockDraftStore.getDraft.mockReturnValue({
                text: 'saved workflow message',
                mode: 'ralph',
                updatedAt: Date.now(),
            });
            mockRalphEnabled.value = false;

            render(<NewChatArea workspaceId="ws-1" />);

            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
            expect(screen.queryByTestId('workflow-mode-trigger')).toBeNull();
            expect(screen.getByTestId('chat-input-bar').className).toContain('border-yellow-500');
        });

        it('restores modelOverride from saved draft on mount', () => {
            mockDraftStore.getDraft.mockReturnValue({
                text: 'hello',
                mode: 'ask',
                updatedAt: Date.now(),
                modelOverride: 'gpt-5.4',
            });

            render(<NewChatArea workspaceId="ws-1" />);

            expect(mockModelCommand.setModelOverride).toHaveBeenCalledWith('gpt-5.4');
        });

        it('saves draft on input change (debounced)', () => {
            vi.useFakeTimers();
            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello draft' } });

            // Advance past the 300ms debounce
            act(() => { vi.advanceTimersByTime(350); });

            expect(mockDraftStore.setDraft).toHaveBeenCalledWith(
                'new-chat:ws-1',
                'Hello draft',
                'ask',
                null,
                null,
            );
            vi.useRealTimers();
        });

        it('clears draft after successful send', async () => {
            mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'sent-task' } });

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'test message' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(mockDraftStore.clearDraft).toHaveBeenCalledWith('new-chat:ws-1');
        });

        it('does not clear draft when send fails', async () => {
            mockEnqueueTask.mockRejectedValueOnce(new Error('fail'));

            render(<NewChatArea workspaceId="ws-1" />);
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'test' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(mockDraftStore.clearDraft).not.toHaveBeenCalled();
        });

        it('uses __global__ key when workspaceId is undefined', () => {
            render(<NewChatArea />);

            expect(mockDraftStore.newChatDraftKey).toHaveBeenCalledWith(undefined);
            expect(mockDraftStore.getDraft).toHaveBeenCalledWith('new-chat:__global__');
        });
    });

    describe('agent selector chip — claude provider', () => {
        it('renders claude option in the agent selector menu (disabled when unavailable)', async () => {
            await act(async () => {
                render(<NewChatArea workspaceId="ws-1" />);
            });
            // Wait for providers to load (button becomes enabled when loading=false)
            await waitFor(() => {
                const btn = screen.getByTestId('agent-selector-chip-btn') as HTMLButtonElement;
                expect(btn.disabled).toBe(false);
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            });
            const claudeOption = screen.getByTestId('agent-option-claude');
            expect(claudeOption).toBeTruthy();
            // Claude is disabled in the mock (enabled: false, available: false)
            expect((claudeOption as HTMLButtonElement).disabled).toBe(true);
        });

        it('shows disabled reason for claude when it is unavailable', async () => {
            await act(async () => {
                render(<NewChatArea workspaceId="ws-1" />);
            });
            await waitFor(() => {
                const btn = screen.getByTestId('agent-selector-chip-btn') as HTMLButtonElement;
                expect(btn.disabled).toBe(false);
            });
            await act(async () => {
                fireEvent.click(screen.getByTestId('agent-selector-chip-btn'));
            });
            const claudeOption = screen.getByTestId('agent-option-claude');
            expect(claudeOption.title).toContain('Claude Code not installed');
        });
    });

    describe('ralph mode – goal.md prompt suffix', () => {
        beforeEach(() => {
            mockRalphEnabled.value = true;
        });

        it('shows a Ralph split submit control only when Ralph mode is selected', () => {
            render(<NewChatArea workspaceId="ws-1" />);

            expect(screen.queryByTestId('new-chat-ralph-submit-split')).toBeNull();
            expect(screen.queryByTestId('new-chat-ralph-start-from-goal-btn')).toBeNull();

            selectRalphMode();

            expect(screen.getByTestId('new-chat-ralph-submit-split')).toBeTruthy();
            expect(screen.getByTestId('new-chat-send-btn').textContent).toContain('Grill');
            expect(screen.getByTestId('new-chat-ralph-start-from-goal-btn').textContent).toContain('Start from goal...');

            fireEvent.click(screen.getByTestId('mode-pill-ask'));
            expect(screen.queryByTestId('new-chat-ralph-start-from-goal-btn')).toBeNull();
            expect(screen.getByTestId('new-chat-send-btn').textContent).toContain('Send');
        });

        it('appends goal.md instruction when ralph mode is selected', async () => {
            mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'ralph-task-1' } });
            mockSlashCommands.parseAndExtract.mockReturnValue({ skills: [], prompt: '' });

            render(<NewChatArea workspaceId="ws-1" />);

            selectRalphMode();

            // Type a message and send
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Build a CLI tool' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            const body = mockEnqueueTask.mock.calls[0][0];
            expect(body.payload.mode).toBe('ask');
            expect(body.payload.prompt).toContain('Build a CLI tool');
            expect(body.payload.prompt).toContain('.goal.md');
            expect(body.payload.prompt).toContain('finished grilling');
            expect(body.payload.context.ralph.phase).toBe('grilling');
            expect(body.payload.context.skills).toContain('grill-me');
        });

        it('opens an editable direct-goal review dialog prefilled from the composer without mutating the draft on cancel', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            selectRalphMode();

            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: '## Goal Build a thing' } });

            fireEvent.click(screen.getByTestId('new-chat-ralph-start-from-goal-btn'));

            const dialog = screen.getByTestId('ralph-launch-dialog');
            const editor = within(dialog).getByTestId('ralph-goal-preview') as HTMLTextAreaElement;
            expect(editor.value).toBe('## Goal Build a thing');

            fireEvent.change(editor, { target: { value: '## Goal\nEdited in review only' } });
            fireEvent.click(within(dialog).getByText('Cancel'));

            expect(screen.queryByTestId('ralph-launch-dialog')).toBeNull();
            expect(input.value).toBe('## Goal Build a thing');
        });

        it('posts edited direct-goal text to ralph-launch with workspace root and selected AI settings', async () => {
            mockModelCommand.modelOverride = 'gpt-5.4';
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => ({ processId: 'queue_direct-goal-1' }),
            });

            render(<NewChatArea workspaceId="ws-1" />);
            selectRalphMode();

            fireEvent.click(screen.getByTestId('effort-pill-trigger-btn'));
            fireEvent.click(screen.getByTestId('effort-pill-option-high'));

            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: '## Goal\nOriginal goal' } });
            fireEvent.click(screen.getByTestId('new-chat-ralph-start-from-goal-btn'));

            const dialog = screen.getByTestId('ralph-launch-dialog');
            const editor = within(dialog).getByTestId('ralph-goal-preview') as HTMLTextAreaElement;
            fireEvent.change(editor, { target: { value: '## Goal\nEdited goal' } });

            await act(async () => {
                fireEvent.click(within(dialog).getByTestId('ralph-launch-confirm-btn'));
            });

            const launchCall = mockFetch.mock.calls.find((call: any[]) => String(call[0]).endsWith('/ralph-launch'));
            expect(launchCall).toBeTruthy();
            const launchBody = JSON.parse(launchCall![1].body);
            expect(launchBody).toEqual({
                goalSpec: '## Goal\nEdited goal',
                workspaceId: 'ws-1',
                provider: 'copilot',
                folderPath: '/home/user/repo',
                workingDirectory: '/home/user/repo',
                config: {
                    model: 'gpt-5.4',
                    reasoningEffort: 'high',
                },
            });

            expect(mockEnqueueTask).not.toHaveBeenCalled();
            expect(mockQueueDispatch).toHaveBeenCalledWith({
                type: 'SELECT_QUEUE_TASK',
                id: 'queue_direct-goal-1',
                repoId: 'ws-1',
            });
            expect(location.hash).toBe('#repos/ws-1/chats/queue_direct-goal-1');
            expect(mockAppDispatch).toHaveBeenCalledWith({
                type: 'UPDATE_ONBOARDING',
                payload: { hasUsedChat: true },
            });
            expect(mockDraftStore.clearDraft).toHaveBeenCalledWith('new-chat:ws-1');
            expect(input.value).toBe('');
        });

        it('opens a direct-goal launch under its selected remote execution owner', async () => {
            mockRalphRepos.value.push({ workspace: {
                id: 'ws-remote', name: 'Remote execution', rootPath: '/remote/repo', baseUrl: 'https://remote.example',
                remote: { serverId: 'srv-remote', serverLabel: 'Remote', baseUrl: 'https://remote.example', offline: false },
            } });
            registerCloneBaseUrls([{ workspaceId: 'ws-remote', serverId: 'srv-remote', baseUrl: 'https://remote.example' }]);
            mockFetch.mockImplementation((url: string) => Promise.resolve({ ok: true,
                json: async () => String(url).endsWith('/ralph-launch') ? { processId: 'queue_remote-goal' } : {},
            }));
            render(<NewChatArea workspaceId="ws-1" />);
            selectRalphMode();
            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: '## Goal Build it' } });
            fireEvent.click(screen.getByTestId('new-chat-ralph-start-from-goal-btn'));
            fireEvent.change(screen.getByTestId('ralph-launch-execution-repo-select'), { target: { value: 'srv-remote:ws-remote' } });
            await act(async () => { fireEvent.click(screen.getByTestId('ralph-launch-confirm-btn')); });
            expect(mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/ralph-launch'))).toHaveLength(1);
            expect(mockQueueDispatch).toHaveBeenCalledWith({
                type: 'SELECT_QUEUE_TASK', id: 'queue_remote-goal', repoId: 'remote:srv-remote:ws-remote',
            });
            expect(location.hash).toBe('#repos/remote%3Asrv-remote%3Aws-remote/chats/queue_remote-goal');
            expect(mockEnqueueTask).not.toHaveBeenCalled();
        });

        it('ignores a direct-goal launch after navigation without queuing another chat', async () => {
            let finish!: (response: any) => void;
            mockFetch.mockImplementation((url: string) => String(url).endsWith('/ralph-launch')
                ? new Promise(resolve => { finish = resolve; })
                : Promise.resolve({ ok: true, json: async () => ({}) }));
            render(<NewChatArea workspaceId="ws-1" />);
            selectRalphMode();
            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: '## Goal Build it' } });
            fireEvent.click(screen.getByTestId('new-chat-ralph-start-from-goal-btn'));
            fireEvent.click(screen.getByTestId('ralph-launch-confirm-btn'));
            await waitFor(() => expect(finish).toBeTypeOf('function'));
            history.replaceState(null, '', '#repos/ws-2/chats');
            await act(async () => { finish({ ok: true, json: async () => ({ processId: 'queue_late-ralph' }) }); });
            expect(location.hash).toBe('#repos/ws-2/chats');
            expect(mockQueueDispatch).not.toHaveBeenCalled();
            expect(mockEnqueueTask).not.toHaveBeenCalled();
            expect(mockDraftStore.clearDraft).not.toHaveBeenCalled();
        });

        it('shows a non-blocking warning for direct-goal text without a Goal heading', () => {
            render(<NewChatArea workspaceId="ws-1" />);
            selectRalphMode();

            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Build a thing without markdown heading' } });
            fireEvent.click(screen.getByTestId('new-chat-ralph-start-from-goal-btn'));

            expect(screen.getByTestId('ralph-goal-heading-warning').textContent).toContain('does not contain a ## Goal heading');
            expect((screen.getByTestId('ralph-launch-confirm-btn') as HTMLButtonElement).disabled).toBe(false);
        });

        it('keeps the direct-goal dialog open with edited text when ralph-launch fails', async () => {
            mockFetch.mockResolvedValueOnce({
                ok: false,
                status: 500,
                text: async () => JSON.stringify({ error: 'launch failed' }),
            });

            render(<NewChatArea workspaceId="ws-1" />);
            selectRalphMode();

            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: '## Goal Original' } });
            fireEvent.click(screen.getByTestId('new-chat-ralph-start-from-goal-btn'));

            const editor = screen.getByTestId('ralph-goal-preview') as HTMLTextAreaElement;
            fireEvent.change(editor, { target: { value: '## Goal\nEdited after review' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('ralph-launch-confirm-btn'));
            });

            expect(screen.getByTestId('ralph-launch-dialog')).toBeTruthy();
            expect(screen.getByTestId('ralph-launch-error').textContent).toBe('launch failed');
            expect((screen.getByTestId('ralph-goal-preview') as HTMLTextAreaElement).value).toBe('## Goal\nEdited after review');
            expect(input.value).toBe('## Goal Original');
            expect(mockQueueDispatch).not.toHaveBeenCalledWith(expect.objectContaining({ id: expect.stringContaining('direct') }));
        });

        it('blocks direct-goal confirmation while composer attachments are present', async () => {
            mockFileReader();

            render(<NewChatArea workspaceId="ws-1" />);
            selectRalphMode();

            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: '## Goal\nBuild with attached context' } });

            const fileInput = screen.getByTestId('new-chat-file-input-hidden') as HTMLInputElement;
            await act(async () => {
                fireEvent.change(fileInput, {
                    target: {
                        files: [new File(['details'], 'details.md', { type: 'text/markdown' })],
                    },
                });
            });

            expect(screen.getByTestId('attachment-preview-file')).toBeTruthy();

            fireEvent.click(screen.getByTestId('new-chat-ralph-start-from-goal-btn'));

            expect(screen.getByTestId('ralph-launch-attachment-warning').textContent).toContain('Direct-goal launch sends goal text only');
            expect((screen.getByTestId('ralph-launch-confirm-btn') as HTMLButtonElement).disabled).toBe(true);
            expect(mockFetch).not.toHaveBeenCalledWith('/api/ralph-launch', expect.anything());
        });

        it('does not append goal.md instruction in non-ralph modes', async () => {
            mockEnqueueTask.mockResolvedValueOnce({ task: { id: 'ask-task-1' } });
            mockSlashCommands.parseAndExtract.mockReturnValue({ skills: [], prompt: '' });

            render(<NewChatArea workspaceId="ws-1" />);

            // Stay in ask mode (default)
            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'Hello world' } });

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            const body = mockEnqueueTask.mock.calls[0][0];
            expect(body.payload.prompt).toBe('Hello world');
            expect(body.payload.prompt).not.toContain('.goal.md');
        });
    });

    // ── AC-01/AC-03: items dropped onto the "+ New chat" button seed the composer ──
    describe('new-chat seed context', () => {
        beforeEach(() => {
            resetNewChatSeedContext();
            mockSessionContextAttachmentsEnabled.value = true;
        });
        afterEach(() => {
            resetNewChatSeedContext();
        });

        function fileSelection(workspace = 'ws-1') {
            return createFileSelectionContextPayload({
                sourceWorkspaceId: workspace,
                filePath: 'src/status.ts',
                range: { start: 24, end: 35 },
                snippet: 'selected code',
            })!;
        }

        it('routes Monaco fallback to its workspace when another composer subscribes first', async () => {
            resetActiveChatAttach();
            render(<>
                <InitialChatComposer workspaceId="ws-2" testIdPrefix="other-chat" onSubmit={vi.fn()} />
                <NewChatArea workspaceId="ws-1" />
            </>);
            const input = screen.getByTestId('new-chat-input');
            fireEvent.change(input, { target: { value: 'keep this draft' } });
            screen.getByTestId('other-chat-input').focus();
            act(() => { expect(attachSelectionToChat('ws-1', fileSelection())).toBe('new-chat'); });
            await waitFor(() => expect(within(screen.getByTestId('new-chat-area')).getByTestId('attached-file-selection-context-chip')).toBeTruthy());
            expect(within(screen.getByTestId('other-chat-area')).queryByTestId('attached-file-selection-context-chip')).toBeNull();
            expect(document.activeElement).toBe(input);
            expect((input as HTMLInputElement).value).toBe('keep this draft');
            expect(peekNewChatSeedContext()).toEqual([]);
            expect(mockEnqueueTask).not.toHaveBeenCalled();
        });

        it('isolates local and two remote Activity owners sharing a workspace id', async () => {
            resetActiveChatAttach();
            render(<>
                <InitialChatComposer workspaceId="ws-1" testIdPrefix="notes" onSubmit={vi.fn()} />
                <InitialChatComposer workspaceId="ws-1" sourceSelectionId="remote:a:ws-1" testIdPrefix="review" onSubmit={vi.fn()} />
                <InitialChatComposer workspaceId="ws-1" newChatSeedDestinationId="ws-1" testIdPrefix="local" onSubmit={vi.fn()} />
                <InitialChatComposer workspaceId="ws-1" newChatSeedDestinationId="remote:a:ws-1" testIdPrefix="remote-a" onSubmit={vi.fn()} />
                <NewChatArea workspaceId="ws-1" sourceSelectionId="remote:b:ws-1" />
            </>);
            for (const [destination, prefix] of [
                ['remote:b:ws-1', 'new-chat'], ['remote:a:ws-1', 'remote-a'], ['ws-1', 'local'],
            ]) {
                act(() => { expect(attachSelectionToChat(destination, fileSelection())).toBe('new-chat'); });
                await waitFor(() => expect(within(screen.getByTestId(`${prefix}-area`)).getByTestId('attached-file-selection-context-chip')).toBeTruthy());
                expect(document.activeElement).toBe(screen.getByTestId(`${prefix}-input`));
            }
            for (const prefix of ['notes', 'review']) {
                expect(within(screen.getByTestId(`${prefix}-area`)).queryByTestId('attached-file-selection-context-chip')).toBeNull();
            }
            expect(peekNewChatSeedContext()).toEqual([]);
        });

        it('buffers Activity selections when only an adapter composer is mounted', async () => {
            const view = render(<InitialChatComposer workspaceId="ws-1" sourceSelectionId="ws-1" onSubmit={vi.fn()} />);
            const payload = fileSelection();
            act(() => pushNewChatSeedContext([payload]));
            expect(peekNewChatSeedContext()).toEqual([payload]);
            expect(screen.queryByTestId('attached-file-selection-context-chip')).toBeNull();
            view.unmount();
            render(<NewChatArea workspaceId="ws-1" />);
            await screen.findByTestId('attached-file-selection-context-chip');
        });

        it('drains the new clone destination when a mounted Activity owner changes', async () => {
            const view = render(<NewChatArea workspaceId="ws-1" sourceSelectionId="remote:a:ws-1" />);
            const payload = fileSelection();
            act(() => pushNewChatSeedContext([payload], 'remote:b:ws-1'));
            expect(peekNewChatSeedContext()).toEqual([payload]);
            view.rerender(<NewChatArea workspaceId="ws-1" sourceSelectionId="remote:b:ws-1" />);
            await screen.findByTestId('attached-file-selection-context-chip');
            expect(peekNewChatSeedContext()).toEqual([]);
            view.rerender(<NewChatArea workspaceId="ws-1" sourceSelectionId="remote:a:ws-1" />);
            act(() => pushNewChatSeedContext([payload], 'remote:b:ws-1'));
            expect(peekNewChatSeedContext()).toEqual([payload]);
        });

        it('discards a prior clones pending pointer when retrieval resolves after an owner change', async () => {
            let resolveConfig!: (value: any) => void;
            mockGetLlmToolsConfig.mockImplementation(() => new Promise(resolve => { resolveConfig = resolve; }));
            const view = render(<NewChatArea workspaceId="ws-pending-owner" sourceSelectionId="remote:a:ws-pending-owner" />);
            await waitFor(() => expect(resolveConfig).toBeTypeOf('function'));
            act(() => pushNewChatSeedContext([makeSessionPayload({ sourceWorkspaceId: 'ws-pending-owner' })], 'remote:a:ws-pending-owner'));
            expect(peekNewChatSeedContext()).toEqual([]);
            expect(screen.queryByTestId('attached-session-context-chip')).toBeNull();
            act(() => pushNewChatSeedContext([fileSelection('ws-pending-owner')], 'remote:b:ws-pending-owner'));
            view.rerender(<NewChatArea workspaceId="ws-pending-owner" sourceSelectionId="remote:b:ws-pending-owner" />);
            await screen.findByTestId('attached-file-selection-context-chip');
            await act(async () => resolveConfig({ conversationRetrievalAvailable: true, tools: [{ name: 'get_conversation', enabledByDefault: true }], disabledLlmTools: [] }));
            expect(screen.queryByTestId('attached-session-context-chip')).toBeNull();
            act(() => pushNewChatSeedContext([makeSessionPayload({ sourceWorkspaceId: 'ws-pending-owner' })], 'remote:b:ws-pending-owner'));
            await screen.findByTestId('attached-session-context-chip');
        });

        it('keeps a selection buffered until its workspace composer mounts', async () => {
            const other = render(<NewChatArea workspaceId="ws-2" />);
            const selection = fileSelection();
            act(() => pushNewChatSeedContext([selection]));
            expect(screen.queryByTestId('attached-file-selection-context-chip')).toBeNull();
            expect(peekNewChatSeedContext()).toEqual([selection]);
            other.unmount();
            render(<NewChatArea workspaceId="ws-1" />);
            await screen.findByTestId('attached-file-selection-context-chip');
            expect(document.activeElement).toBe(screen.getByTestId('new-chat-input'));
            expect(peekNewChatSeedContext()).toEqual([]);
        });

        it('drains newly matching seeds when the composer changes workspace', async () => {
            const view = render(<NewChatArea workspaceId="ws-2" />);
            act(() => pushNewChatSeedContext([fileSelection()]));
            view.rerender(<NewChatArea workspaceId="ws-1" />);
            await screen.findByTestId('attached-file-selection-context-chip');
            expect(peekNewChatSeedContext()).toEqual([]);
        });

        it('does not consume seeds while attachments are disabled', async () => {
            mockSessionContextAttachmentsEnabled.value = false;
            const view = render(<NewChatArea workspaceId="ws-1" />);
            const selection = fileSelection();
            act(() => pushNewChatSeedContext([selection]));
            expect(peekNewChatSeedContext()).toEqual([selection]);
            expect(screen.queryByTestId('attached-file-selection-context-chip')).toBeNull();
            mockSessionContextAttachmentsEnabled.value = true;
            view.rerender(<NewChatArea workspaceId="ws-1" />);
            await screen.findByTestId('attached-file-selection-context-chip');
            expect(document.activeElement).toBe(screen.getByTestId('new-chat-input'));
        });

        it.each([
            { hidden: true },
            { style: { display: 'none' } },
            { style: { visibility: 'hidden' as const } },
            { inert: '' },
        ])('leaves seeds for a visible composer when an ancestor is %j', async (hiddenProps) => {
            render(<>
                <div {...hiddenProps}>
                    <InitialChatComposer workspaceId="ws-1" newChatSeedDestinationId="ws-1" testIdPrefix="hidden-chat" onSubmit={vi.fn()} />
                </div>
                <NewChatArea workspaceId="ws-1" />
            </>);
            act(() => pushNewChatSeedContext([fileSelection()]));
            await screen.findByTestId('attached-file-selection-context-chip');
            expect(within(screen.getByTestId('hidden-chat-area')).queryByTestId('attached-file-selection-context-chip')).toBeNull();
            expect(document.activeElement).toBe(screen.getByTestId('new-chat-input'));
        });

        it('drains waiting selections when its panel becomes visible', async () => {
            const view = render(<div hidden><NewChatArea workspaceId="ws-1" /></div>);
            const payload = fileSelection();
            act(() => pushNewChatSeedContext([payload]));
            expect(peekNewChatSeedContext()).toEqual([payload]);
            view.rerender(<div><NewChatArea workspaceId="ws-1" /></div>);
            await screen.findByTestId('attached-file-selection-context-chip');
            expect(peekNewChatSeedContext()).toEqual([]);
            expect(document.activeElement).toBe(screen.getByTestId('new-chat-input'));
        });

        it('does not let a composer without a workspace drain workspace selections', () => {
            render(<InitialChatComposer onSubmit={vi.fn()} />);
            const payload = fileSelection();
            act(() => pushNewChatSeedContext([payload]));
            expect(peekNewChatSeedContext()).toEqual([payload]);
            expect(screen.queryByTestId('attached-file-selection-context-chip')).toBeNull();
        });

        it('reports duplicate file selections and focuses the input without a second chip', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            act(() => pushNewChatSeedContext([fileSelection()]));
            await screen.findByTestId('attached-file-selection-context-chip');
            (document.activeElement as HTMLElement).blur();
            act(() => pushNewChatSeedContext([fileSelection()]));
            await waitFor(() => expect(screen.getByTestId('new-chat-session-context-error').textContent).toContain('already attached'));
            expect(screen.getAllByTestId('attached-file-selection-context-chip')).toHaveLength(1);
            expect(document.activeElement).toBe(screen.getByTestId('new-chat-input'));
        });

        it('focuses the input when a diff selection is seeded', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            const payload = createDiffSelectionContextDragPayload({
                sourceWorkspaceId: 'ws-1', filePath: 'src/status.ts',
                newRange: { start: 24, end: 35 }, ref: { type: 'working-tree' }, snippet: '+changed',
            })!;
            act(() => pushNewChatSeedContext([payload]));
            await screen.findByTestId('attached-diff-selection-context-chip');
            expect(document.activeElement).toBe(screen.getByTestId('new-chat-input'));
        });

        it('attaches a pointer item buffered before the composer mounted', async () => {
            // Simulate the button drop happening before the composer exists.
            pushNewChatSeedContext([makeCommitPayload()]);

            render(<NewChatArea workspaceId="ws-1" />);
            await act(async () => {});

            const chip = await screen.findByTestId('attached-commit-context-chip');
            expect(chip.textContent).toContain('Commit abcdef1');
            // No auto-send.
            expect(mockEnqueueTask).not.toHaveBeenCalled();
        });

        it('attaches a session item pushed while the composer is already open', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            await act(async () => {
                pushNewChatSeedContext([makeSessionPayload()]);
            });

            const chip = await screen.findByTestId('attached-session-context-chip');
            expect(chip.textContent).toContain('Source chat');
            expect(mockEnqueueTask).not.toHaveBeenCalled();
        });

        it('appends to an open composer without discarding typed text (append-keep)', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
            fireEvent.change(input, { target: { value: 'review these' } });

            await act(async () => {
                pushNewChatSeedContext([makeCommitPayload()]);
            });
            await screen.findByTestId('attached-commit-context-chip');

            // Second drop appends a chat while keeping the commit and typed text.
            await act(async () => {
                pushNewChatSeedContext([makeSessionPayload()]);
            });
            await screen.findByTestId('attached-session-context-chip');

            expect(screen.getByTestId('attached-commit-context-chip')).toBeTruthy();
            expect((screen.getByTestId('new-chat-input') as HTMLInputElement).value).toBe('review these');
        });

        it('dedupes a repeated item to a single chip', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            await act(async () => {});

            await act(async () => {
                pushNewChatSeedContext([makeCommitPayload()]);
            });
            await screen.findByTestId('attached-commit-context-chip');

            await act(async () => {
                pushNewChatSeedContext([makeCommitPayload()]);
            });
            await act(async () => {});

            expect(screen.getAllByTestId('attached-commit-context-chip')).toHaveLength(1);
        });

        it('attaches every item carried in a single multi-select bundle push (AC-02)', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            await act(async () => {});

            await act(async () => {
                pushNewChatSeedContext([
                    makeCommitPayload({ commitHash: '1'.repeat(16), shortHash: '1111111', label: 'Commit 1111111', subject: 'One', title: 'One' }),
                    makeCommitPayload({ commitHash: '2'.repeat(16), shortHash: '2222222', label: 'Commit 2222222', subject: 'Two', title: 'Two' }),
                ]);
            });
            await waitFor(() => expect(screen.getAllByTestId('attached-commit-context-chip')).toHaveLength(2));
            expect(mockEnqueueTask).not.toHaveBeenCalled();
        });

        it('dedupes duplicate items carried within a single bundle push (AC-03)', async () => {
            // The bundle reader dedupes, but a batch can still reach the composer
            // with repeats; getItems() is stale mid-loop, so the merge must guard
            // against adding the same logical item twice in one pass.
            render(<NewChatArea workspaceId="ws-1" />);
            await act(async () => {});

            await act(async () => {
                pushNewChatSeedContext([makeCommitPayload(), makeCommitPayload()]);
            });
            await screen.findByTestId('attached-commit-context-chip');
            await act(async () => {});

            expect(screen.getAllByTestId('attached-commit-context-chip')).toHaveLength(1);
        });

        it('keeps the default mode when an item is seeded (no auto-switch, AC-03)', async () => {
            render(<NewChatArea workspaceId="ws-1" />);
            await act(async () => {});
            // Default new-chat mode is "ask".
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');

            await act(async () => {
                pushNewChatSeedContext([makeCommitPayload()]);
            });
            await screen.findByTestId('attached-commit-context-chip');

            // Dropping a commit must not switch the mode based on the item kind.
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
        });
    });

    // AC-03: the shared composer offers a generic `allowedModes` filter so a
    // consumer (e.g. the Notes adapter) can pin it to Ask + Autopilot without
    // the component knowing anything about Notes. Every workflow flag is on in
    // these tests, proving the restriction wins over the flags.
    describe('allowedModes restriction', () => {
        // Stable module-scoped reference (mirrors NOTE_CHAT_ALLOWED_MODES).
        const ASK_AUTOPILOT = ['ask', 'autopilot'] as const;

        function enableAllWorkflowFlags() {
            mockRalphEnabled.value = true;
            mockForEachEnabled.value = true;
            mockMapReduceEnabled.value = true;
            mockSentinelEnabled.value = true;
        }

        it('offers only the allowed modes in the full layout despite every workflow flag being enabled', () => {
            enableAllWorkflowFlags();
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    settingsLayout="full"
                    enableRalphDirectGoal={false}
                    allowedModes={ASK_AUTOPILOT}
                />,
            );

            expect(screen.getByTestId('mode-pill-ask')).toBeTruthy();
            expect(screen.getByTestId('mode-pill-autopilot')).toBeTruthy();
            // No workflow mode is reachable: the trigger and its selector are gone.
            expect(screen.queryByTestId('workflow-mode-trigger')).toBeNull();
            expect(screen.queryByTestId('workflow-mode-selector')).toBeNull();
            expect(screen.queryByTestId('mode-pill-ralph')).toBeNull();
            expect(screen.queryByTestId('mode-pill-for-each')).toBeNull();
            expect(screen.queryByTestId('mode-pill-map-reduce')).toBeNull();
            expect(screen.queryByTestId('mode-pill-sentinel')).toBeNull();
        });

        it('offers only the allowed modes in the compact settings editor despite every workflow flag being enabled', () => {
            enableAllWorkflowFlags();
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    testIdPrefix="lens-chat"
                    settingsLayout="compact"
                    enableRalphDirectGoal={false}
                    allowedModes={ASK_AUTOPILOT}
                />,
            );

            fireEvent.click(screen.getByTestId('compact-ai-settings-chip'));

            expect(screen.getByTestId('mode-pill-ask')).toBeTruthy();
            expect(screen.getByTestId('mode-pill-autopilot')).toBeTruthy();
            expect(screen.queryByTestId('workflow-mode-trigger')).toBeNull();
            expect(screen.queryByTestId('mode-pill-ralph')).toBeNull();
        });

        it('falls back to Ask when a restored draft names a mode outside the allowed set', () => {
            enableAllWorkflowFlags();
            mockDraftStore.getDraft.mockReturnValue({ text: 'hi', mode: 'ralph', modelOverride: null });

            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    settingsLayout="full"
                    enableRalphDirectGoal={false}
                    allowedModes={ASK_AUTOPILOT}
                />,
            );

            // The unsupported 'ralph' draft mode normalizes to Ask rather than
            // surfacing a mode the composer cannot offer.
            expect(screen.getByTestId('mode-pill-ask').getAttribute('aria-checked')).toBe('true');
            expect(screen.getByTestId('mode-pill-autopilot').getAttribute('aria-checked')).toBe('false');
            expect(screen.queryByTestId('mode-pill-ralph')).toBeNull();
        });

        it('leaves workflow modes available when allowedModes is omitted (default path unchanged)', () => {
            mockRalphEnabled.value = true;
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    settingsLayout="full"
                />,
            );

            // Without allowedModes the workflow trigger still appears for enabled flags.
            expect(screen.getByTestId('workflow-mode-trigger')).toBeTruthy();
        });
    });

    // AC-04: the shared composer offers a generic pending-prefix + accessory slot
    // (modeled on the active-chat ChatDetail pending-prefix) so an adapter (e.g.
    // Notes) can carry selected-text references without the component branching on
    // any feature. The prefix leads the request body, counts as sendable content,
    // and is cleared only after a successful submission.
    describe('pending prefix and accessory slot', () => {
        const NOTE_PREFIX = '<note_reference path="a.md">selected text</note_reference>\n\n';

        it('renders the accessory node above the input card', () => {
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    accessoryAboveInput={<div data-testid="note-refs">chips</div>}
                />,
            );

            const accessory = screen.getByTestId('note-refs');
            const inputBar = screen.getByTestId('chat-input-bar');
            expect(accessory).toBeTruthy();
            // The accessory precedes the input card in DOM order.
            expect(accessory.compareDocumentPosition(inputBar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        });

        it('renders nothing extra when the accessory slot is omitted', () => {
            render(
                <InitialChatComposer workspaceId="ws-1" onSubmit={vi.fn().mockResolvedValue(null)} />,
            );

            expect(screen.queryByTestId('note-refs')).toBeNull();
            expect(screen.getByTestId('chat-input-bar')).toBeTruthy();
        });

        it('treats a non-empty pending prefix as sendable content with an empty text box', () => {
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    pendingPrefix={NOTE_PREFIX}
                />,
            );

            // No typed text and no attachments — the prefix alone keeps Send enabled.
            expect((screen.getByTestId('new-chat-send-btn') as HTMLButtonElement).disabled).toBe(false);
        });

        it('keeps Send disabled when the prefix is whitespace-only and the box is empty', () => {
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    pendingPrefix={'   \n\n'}
                />,
            );

            expect((screen.getByTestId('new-chat-send-btn') as HTMLButtonElement).disabled).toBe(true);
        });

        it('prepends the pending prefix ahead of the typed input and clears it on success', async () => {
            const onSubmit = vi.fn().mockResolvedValue('task-1');
            const onClearPendingPrefix = vi.fn();
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    pendingPrefix={NOTE_PREFIX}
                    onClearPendingPrefix={onClearPendingPrefix}
                />,
            );

            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'What does this do?' } });
            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(onSubmit).toHaveBeenCalledTimes(1);
            // Prefix leads, typed input follows, each appearing once.
            expect(onSubmit.mock.calls[0][0].prompt).toBe(`${NOTE_PREFIX}What does this do?`);
            expect(onClearPendingPrefix).toHaveBeenCalledTimes(1);
        });

        it('sends the prefix as the request body when the text box is empty', async () => {
            const onSubmit = vi.fn().mockResolvedValue('task-1');
            const onClearPendingPrefix = vi.fn();
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    pendingPrefix={NOTE_PREFIX}
                    onClearPendingPrefix={onClearPendingPrefix}
                />,
            );

            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(onSubmit).toHaveBeenCalledTimes(1);
            expect(onSubmit.mock.calls[0][0].prompt).toBe(NOTE_PREFIX);
            expect(onClearPendingPrefix).toHaveBeenCalledTimes(1);
        });

        it('leaves the pending prefix and typed input intact when submission fails', async () => {
            const onSubmit = vi.fn().mockRejectedValue(new Error('create failed'));
            const onClearPendingPrefix = vi.fn();
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    pendingPrefix={NOTE_PREFIX}
                    onClearPendingPrefix={onClearPendingPrefix}
                />,
            );

            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Retry me' } });
            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(onSubmit).toHaveBeenCalledTimes(1);
            // Failure path: prefix is not consumed and the typed text is preserved.
            expect(onClearPendingPrefix).not.toHaveBeenCalled();
            expect((screen.getByTestId('new-chat-input') as HTMLInputElement).value).toBe('Retry me');
        });

        it('leaves Send disabled and prompt composition unchanged when the prefix props are omitted', async () => {
            const onSubmit = vi.fn().mockResolvedValue('task-1');
            render(
                <InitialChatComposer workspaceId="ws-1" onSubmit={onSubmit} />,
            );

            // Default path unchanged: no prefix, empty box → disabled.
            expect((screen.getByTestId('new-chat-send-btn') as HTMLButtonElement).disabled).toBe(true);

            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Plain prompt' } });
            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(onSubmit.mock.calls[0][0].prompt).toBe('Plain prompt');
        });
    });

    // AC-04: Notes uses the shared initial composer, so the composer itself must
    // prove the empty-text send matrix: files-only, attached-context-only, and
    // local /new·/clear commands that preserve pending references plus sidecars.
    describe('Notes shared-composer submission matrix', () => {
        const NOTE_PREFIX = '<note_reference path="a.md">selected text</note_reference>\n\n';

        it('submits a file-only Notes composer message with an empty prompt and attachment payload', async () => {
            mockFileReader();
            const onSubmit = vi.fn().mockResolvedValue('task-file-only');
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    testIdPrefix="note-chat"
                    settingsLayout="compact"
                    allowedModes={['ask', 'autopilot']}
                    enableRalphDirectGoal={false}
                />,
            );

            await act(async () => {});
            await act(async () => {
                fireEvent.change(screen.getByTestId('note-chat-file-input-hidden'), {
                    target: {
                        files: [new File(['file-only body'], 'file-only.md', { type: 'text/markdown' })],
                    },
                });
            });

            expect(screen.getByText('file-only.md')).toBeTruthy();
            expect((screen.getByTestId('note-chat-send-btn') as HTMLButtonElement).disabled).toBe(false);

            await act(async () => {
                fireEvent.click(screen.getByTestId('note-chat-send-btn'));
            });

            expect(onSubmit).toHaveBeenCalledTimes(1);
            const submission = onSubmit.mock.calls[0][0];
            expect(submission.prompt).toBe('');
            expect(submission.attachments).toEqual([
                {
                    name: 'file-only.md',
                    mimeType: 'text/markdown',
                    size: 14,
                    dataUrl: 'data:text/markdown;base64,test',
                },
            ]);
            expect(screen.queryByText('file-only.md')).toBeNull();
        });

        it('submits a shared-context-only Notes composer message with no typed text', async () => {
            mockSessionContextAttachmentsEnabled.value = true;
            const onSubmit = vi.fn().mockResolvedValue('task-context-only');
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    testIdPrefix="note-chat"
                    settingsLayout="compact"
                    allowedModes={['ask', 'autopilot']}
                    enableRalphDirectGoal={false}
                />,
            );
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(makeSessionPayload({ title: 'Context only source' })),
            });

            expect(await screen.findByTestId('attached-session-context-chip')).toBeTruthy();
            expect((screen.getByTestId('note-chat-send-btn') as HTMLButtonElement).disabled).toBe(false);

            await act(async () => {
                fireEvent.click(screen.getByTestId('note-chat-send-btn'));
            });

            expect(onSubmit).toHaveBeenCalledTimes(1);
            const prompt = onSubmit.mock.calls[0][0].prompt;
            expect(prompt).toContain('<attached_session_context version="1">');
            expect(prompt).toContain('<title>Context only source</title>');
            expect(prompt).not.toContain('<instruction>');
            expect(prompt.endsWith('\n\n')).toBe(true);
            expect(prompt).not.toContain('undefined');
            expect(screen.queryByTestId('attached-session-context-chip')).toBeNull();
        });

        it('preserves file attachments, shared context, and pending prefix when /new and /clear are intercepted', async () => {
            mockFileReader();
            mockSessionContextAttachmentsEnabled.value = true;
            const onSubmit = vi.fn().mockResolvedValue('task-should-not-send');
            const onClearPendingPrefix = vi.fn();
            const interceptSubmit = vi.fn((raw: string) => /^\/(new|clear)$/i.test(raw));
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    interceptSubmit={interceptSubmit}
                    pendingPrefix={NOTE_PREFIX}
                    onClearPendingPrefix={onClearPendingPrefix}
                    testIdPrefix="note-chat"
                    settingsLayout="compact"
                    allowedModes={['ask', 'autopilot']}
                    enableRalphDirectGoal={false}
                />,
            );
            await waitFor(() => expect(mockGetLlmToolsConfig).toHaveBeenCalledWith('ws-1'));
            await act(async () => {});

            await act(async () => {
                fireEvent.change(screen.getByTestId('note-chat-file-input-hidden'), {
                    target: {
                        files: [new File(['reset command context'], 'reset-context.md', { type: 'text/markdown' })],
                    },
                });
            });
            fireEvent.drop(screen.getByTestId('chat-input-stack'), {
                dataTransfer: makeSessionDataTransfer(makeSessionPayload({ title: 'Reset context source' })),
            });
            expect(screen.getByText('reset-context.md')).toBeTruthy();
            expect(await screen.findByTestId('attached-session-context-chip')).toBeTruthy();

            for (const command of ['/new', '/clear']) {
                fireEvent.change(screen.getByTestId('note-chat-input'), { target: { value: command } });
                await act(async () => {
                    fireEvent.click(screen.getByTestId('note-chat-send-btn'));
                });

                expect((screen.getByTestId('note-chat-input') as HTMLInputElement).value).toBe('');
                expect(screen.getByText('reset-context.md')).toBeTruthy();
                expect(screen.getByTestId('attached-session-context-chip')).toBeTruthy();
            }

            expect(interceptSubmit).toHaveBeenCalledWith('/new');
            expect(interceptSubmit).toHaveBeenCalledWith('/clear');
            expect(onSubmit).not.toHaveBeenCalled();
            expect(onClearPendingPrefix).not.toHaveBeenCalled();
        });
    });

    // AC-05: Notes draft keys must isolate both the localStorage text draft and
    // the sessionStorage attachment sidecar across note A, note B, and Workspace
    // scope. This mounts the real shared composer with Notes draft keys rather
    // than testing the key helper or sidecar store in isolation.
    describe('Notes draft keys and attachment sidecars', () => {
        it('restores text and attachments independently for note A, note B, and Workspace scope, then clears only the active draft on success', async () => {
            vi.useFakeTimers();
            mockFileReader();
            sessionStorage.clear();
            const textDrafts = new Map<string, any>();
            mockDraftStore.getDraft.mockImplementation((key: string) => textDrafts.get(key) ?? null);
            mockDraftStore.setDraft.mockImplementation((
                key: string,
                text: string,
                mode: string,
                modelOverride?: string | null,
                effortOverride?: string | null,
            ) => {
                if (!text) {
                    textDrafts.delete(key);
                    return;
                }
                textDrafts.set(key, {
                    text,
                    mode,
                    updatedAt: Date.now(),
                    ...(modelOverride ? { modelOverride } : {}),
                    ...(effortOverride ? { effortOverride } : {}),
                });
            });
            mockDraftStore.clearDraft.mockImplementation((key: string) => {
                textDrafts.delete(key);
            });

            const noteAKey = notesChatDraftKey('ws-1', 'per-note', 'notes/A.md');
            const noteBKey = notesChatDraftKey('ws-1', 'per-note', 'notes/B.md');
            const workspaceKey = notesChatDraftKey('ws-1', 'per-workspace', 'notes/A.md');
            const onSubmit = vi.fn().mockResolvedValue('task-draft-send');

            const renderNoteComposer = (draftKey: string) => render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    testIdPrefix="note-chat"
                    draftKey={draftKey}
                    settingsLayout="compact"
                    allowedModes={['ask', 'autopilot']}
                    enableRalphDirectGoal={false}
                />,
            );
            const addAttachment = async (name: string, content: string) => {
                await act(async () => {
                    fireEvent.change(screen.getByTestId('note-chat-file-input-hidden'), {
                        target: {
                            files: [new File([content], name, { type: 'text/plain' })],
                        },
                    });
                });
                expect(screen.getByText(name)).toBeTruthy();
            };
            const saveTextDraft = async () => {
                await act(async () => {
                    vi.advanceTimersByTime(350);
                });
            };

            let view = renderNoteComposer(noteAKey);
            await act(async () => {});
            fireEvent.change(screen.getByTestId('note-chat-input'), { target: { value: 'Draft for note A' } });
            await addAttachment('note-a.txt', 'A sidecar');
            await saveTextDraft();
            expect(textDrafts.get(noteAKey)?.text).toBe('Draft for note A');
            expect(sessionStorage.getItem(attachmentDraftStorageKey(noteAKey))).toContain('note-a.txt');
            view.unmount();

            view = renderNoteComposer(noteBKey);
            await act(async () => {});
            fireEvent.change(screen.getByTestId('note-chat-input'), { target: { value: 'Draft for note B' } });
            await addAttachment('note-b.txt', 'B sidecar');
            await saveTextDraft();
            expect(textDrafts.get(noteBKey)?.text).toBe('Draft for note B');
            expect(sessionStorage.getItem(attachmentDraftStorageKey(noteBKey))).toContain('note-b.txt');
            view.unmount();

            view = renderNoteComposer(workspaceKey);
            await act(async () => {});
            fireEvent.change(screen.getByTestId('note-chat-input'), { target: { value: 'Workspace draft' } });
            await addAttachment('workspace.txt', 'Workspace sidecar');
            await saveTextDraft();
            expect(textDrafts.get(workspaceKey)?.text).toBe('Workspace draft');
            expect(sessionStorage.getItem(attachmentDraftStorageKey(workspaceKey))).toContain('workspace.txt');
            view.unmount();

            view = renderNoteComposer(noteAKey);
            await act(async () => {});
            expect((screen.getByTestId('note-chat-input') as HTMLInputElement).value).toBe('Draft for note A');
            expect(screen.getByText('note-a.txt')).toBeTruthy();
            expect(screen.queryByText('note-b.txt')).toBeNull();
            expect(screen.queryByText('workspace.txt')).toBeNull();
            view.unmount();

            view = renderNoteComposer(noteBKey);
            await act(async () => {});
            expect((screen.getByTestId('note-chat-input') as HTMLInputElement).value).toBe('Draft for note B');
            expect(screen.getByText('note-b.txt')).toBeTruthy();
            expect(screen.queryByText('note-a.txt')).toBeNull();
            expect(screen.queryByText('workspace.txt')).toBeNull();
            view.unmount();

            view = renderNoteComposer(workspaceKey);
            await act(async () => {});
            expect((screen.getByTestId('note-chat-input') as HTMLInputElement).value).toBe('Workspace draft');
            expect(screen.getByText('workspace.txt')).toBeTruthy();
            expect(screen.queryByText('note-a.txt')).toBeNull();
            expect(screen.queryByText('note-b.txt')).toBeNull();
            view.unmount();

            view = renderNoteComposer(noteAKey);
            await act(async () => {});
            expect((screen.getByTestId('note-chat-input') as HTMLInputElement).value).toBe('Draft for note A');
            expect(screen.getByText('note-a.txt')).toBeTruthy();
            await act(async () => {
                fireEvent.click(screen.getByTestId('note-chat-send-btn'));
            });

            expect(onSubmit).toHaveBeenCalledTimes(1);
            expect(onSubmit.mock.calls[0][0].prompt).toBe('Draft for note A');
            expect(mockDraftStore.clearDraft).toHaveBeenCalledWith(noteAKey);
            expect(textDrafts.has(noteAKey)).toBe(false);
            expect(sessionStorage.getItem(attachmentDraftStorageKey(noteAKey))).toBeNull();
            expect(textDrafts.get(noteBKey)?.text).toBe('Draft for note B');
            expect(textDrafts.get(workspaceKey)?.text).toBe('Workspace draft');
            expect(sessionStorage.getItem(attachmentDraftStorageKey(noteBKey))).toContain('note-b.txt');
            expect(sessionStorage.getItem(attachmentDraftStorageKey(workspaceKey))).toContain('workspace.txt');
            view.unmount();

            view = renderNoteComposer(noteBKey);
            await act(async () => {});
            expect((screen.getByTestId('note-chat-input') as HTMLInputElement).value).toBe('Draft for note B');
            expect(screen.getByText('note-b.txt')).toBeTruthy();
            view.unmount();

            view = renderNoteComposer(workspaceKey);
            await act(async () => {});
            expect((screen.getByTestId('note-chat-input') as HTMLInputElement).value).toBe('Workspace draft');
            expect(screen.getByText('workspace.txt')).toBeTruthy();
            view.unmount();
        });
    });

    // AC-02: the shared composer accepts a generic hero icon so an adapter (e.g.
    // Notes) keeps its own empty-state identity — its robot — without the
    // component knowing anything about the feature.
    describe('heroIcon', () => {
        it('renders the default 💬 icon when heroIcon is omitted', () => {
            render(<InitialChatComposer workspaceId="ws-1" onSubmit={vi.fn().mockResolvedValue(null)} />);
            expect(screen.getByText('💬')).toBeTruthy();
        });

        it('renders a custom hero icon and drops the default', () => {
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    heroIcon="🤖"
                    heroTitle="Notes Chat"
                />,
            );

            expect(screen.getByText('🤖')).toBeTruthy();
            expect(screen.queryByText('💬')).toBeNull();
            expect(screen.getByText('Notes Chat')).toBeTruthy();
        });
    });

    // AC-04: the shared composer offers a generic pre-submit interceptor so an
    // adapter can handle local commands (the Notes /new and /clear resets)
    // without the component branching on any feature. A consumed command clears
    // only the typed text and skips submission — attachments and the pending
    // prefix (references) are preserved.
    describe('interceptSubmit', () => {
        it('consumes a matching command: skips onSubmit, clears the typed input, preserves the pending prefix', async () => {
            const onSubmit = vi.fn().mockResolvedValue('task-1');
            const onClearPendingPrefix = vi.fn();
            const interceptSubmit = vi.fn((raw: string) => raw === '/clear');
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    interceptSubmit={interceptSubmit}
                    pendingPrefix={'<note_reference path="a.md">x</note_reference>\n\n'}
                    onClearPendingPrefix={onClearPendingPrefix}
                />,
            );

            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: '/clear' } });
            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(interceptSubmit).toHaveBeenCalledWith('/clear');
            expect(onSubmit).not.toHaveBeenCalled();
            // Only the typed command is cleared; the pending prefix is not consumed.
            expect((screen.getByTestId('new-chat-input') as HTMLInputElement).value).toBe('');
            expect(onClearPendingPrefix).not.toHaveBeenCalled();
        });

        it('receives the trimmed input and falls through to normal submission when it returns false', async () => {
            const onSubmit = vi.fn().mockResolvedValue('task-1');
            const interceptSubmit = vi.fn(() => false);
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={onSubmit}
                    interceptSubmit={interceptSubmit}
                />,
            );

            fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: '  hello  ' } });
            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            // Called with the trimmed text, then normal submission proceeds.
            expect(interceptSubmit).toHaveBeenCalledWith('hello');
            expect(onSubmit).toHaveBeenCalledTimes(1);
            expect(onSubmit.mock.calls[0][0].prompt).toBe('hello');
        });

        it('is never reached when there is nothing to submit (guard runs first)', async () => {
            const interceptSubmit = vi.fn(() => true);
            render(
                <InitialChatComposer
                    workspaceId="ws-1"
                    onSubmit={vi.fn().mockResolvedValue(null)}
                    interceptSubmit={interceptSubmit}
                />,
            );

            // Empty box, no prefix, no attachments → Send is disabled and the
            // interceptor is never consulted.
            await act(async () => {
                fireEvent.click(screen.getByTestId('new-chat-send-btn'));
            });

            expect(interceptSubmit).not.toHaveBeenCalled();
        });
    });
});


// ============================================================================
// Chat style selector
// ============================================================================

describe('NewChatArea — chat style', () => {
    async function send(prompt = 'Hello') {
        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: prompt } });
        await act(async () => {
            fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        });
        return mockEnqueueTask.mock.calls[0][0];
    }

    it('hides the Style chip when the owning server has the flag off', async () => {
        mockChatStyleEnabled.value = false;
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('new-chat-send-btn')).toBeTruthy());
        expect(screen.queryByTestId('chat-style-selector')).toBeNull();
    });

    // Regression: useResolveCloneBaseUrl hands the composer a bare server root
    // (no /api). The probe used to hit `${root}/config/runtime`, get the SPA
    // HTML back, and cache the chip off for every remote repo.
    it('shows the Style chip for a remote repo whose owning server has the flag on', async () => {
        mockChatStyleEnabled.value = false; // local flag off — the remote answer must drive the chip
        registerCloneBaseUrls([{ workspaceId: 'ws-remote', baseUrl: 'http://remote-server:4000' }]);
        mockAppState.workspaces = [{ id: 'ws-remote', rootPath: '/home/user/remote-repo' }];
        mockFetch.mockImplementation(async (url: unknown) => (
            url === 'http://remote-server:4000/api/config/runtime'
                ? { ok: true, json: async () => ({ features: { chatStyleSelectorEnabled: true } }) }
                : { ok: true, json: async () => ({}) }
        ));

        render(<NewChatArea workspaceId="ws-remote" />);

        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());
        expect(mockFetch).toHaveBeenCalledWith('http://remote-server:4000/api/config/runtime');
    });

    it('omits chatStyle from the payload when the flag is off', async () => {
        mockChatStyleEnabled.value = false;
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 't1' } });
        render(<NewChatArea workspaceId="ws-1" />);

        expect((await send()).payload.chatStyle).toBeUndefined();
    });

    it('shows the chip and starts a new chat on Default', async () => {
        mockChatStyleEnabled.value = true;
        render(<NewChatArea workspaceId="ws-1" />);

        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());
        expect(screen.getByTestId('chat-style-selector').getAttribute('data-style-value')).toBe('default');
        expect(screen.getByTestId('chat-style-label').textContent).toBe('Style: Default');
    });

    it('sends chatStyle: default when the user leaves the chip alone', async () => {
        mockChatStyleEnabled.value = true;
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 't1' } });
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());

        expect((await send()).payload.chatStyle).toBe('default');
    });

    // features.defaultChatStyle — the composer opens on the admin's choice, and
    // the pick rides the payload so the server never has to guess.
    it('starts a new chat on the configured server default', async () => {
        mockChatStyleEnabled.value = true;
        mockDefaultChatStyle.value = 'direct';
        render(<NewChatArea workspaceId="ws-1" />);

        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());
        expect(screen.getByTestId('chat-style-selector').getAttribute('data-style-value')).toBe('direct');
        expect(screen.getByTestId('chat-style-label').textContent).toBe('Style: Direct');
    });

    it('sends the configured server default on the payload when the chip is left alone', async () => {
        mockChatStyleEnabled.value = true;
        mockDefaultChatStyle.value = 'structured';
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 't1' } });
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());

        expect((await send()).payload.chatStyle).toBe('structured');
    });

    it('lets the user override the configured server default back to Default', async () => {
        mockChatStyleEnabled.value = true;
        mockDefaultChatStyle.value = 'direct';
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 't1' } });
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());

        fireEvent.click(screen.getByTestId('chat-style-trigger-btn'));
        fireEvent.click(screen.getByTestId('chat-style-option-default'));

        expect((await send()).payload.chatStyle).toBe('default');
    });

    it('ignores any saved repo preference — new chats never inherit a style', async () => {
        mockChatStyleEnabled.value = true;
        mockRepoPrefs.value = { lastChatStyle: 'direct' };
        render(<NewChatArea workspaceId="ws-1" />);

        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());
        expect(screen.getByTestId('chat-style-selector').getAttribute('data-style-value')).toBe('default');
    });

    it('does not write the pick to repo-scoped preferences', async () => {
        mockChatStyleEnabled.value = true;
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());

        fireEvent.click(screen.getByTestId('chat-style-trigger-btn'));
        fireEvent.click(screen.getByTestId('chat-style-option-structured'));

        expect(screen.getByTestId('chat-style-selector').getAttribute('data-style-value')).toBe('structured');
        expect(mockPatchRepo).not.toHaveBeenCalledWith('ws-1', expect.objectContaining({ lastChatStyle: expect.anything() }));
    });

    it('sends the selected style on the new-chat payload', async () => {
        mockChatStyleEnabled.value = true;
        mockEnqueueTask.mockResolvedValueOnce({ task: { id: 't1' } });
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());

        fireEvent.click(screen.getByTestId('chat-style-trigger-btn'));
        fireEvent.click(screen.getByTestId('chat-style-option-direct'));

        expect((await send()).payload.chatStyle).toBe('direct');
    });

    it('hides the chip for out-of-scope modes like Ralph', async () => {
        mockChatStyleEnabled.value = true;
        mockRalphEnabled.value = true;
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());

        fireEvent.click(screen.getByTestId('workflow-mode-trigger'));
        fireEvent.click(screen.getByTestId('workflow-mode-option-ralph'));
        expect(screen.queryByTestId('chat-style-selector')).toBeNull();
    });

    // The inline toolbar puts Effort before Style, matching the compact settings
    // editor. Guards against the two layouts drifting apart again.
    function expectPrecedes(first: HTMLElement, second: HTMLElement) {
        expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    it('orders the inline toolbar model · effort · style in legacy (non-tier) mode', async () => {
        mockChatStyleEnabled.value = true;
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('chat-style-selector')).toBeTruthy());

        const toolbar = screen.getByTestId('chat-input-toolbar');
        const model = within(toolbar).getByTestId('model-picker-chip');
        const effort = within(toolbar).getByTestId('effort-pill-selector');
        const style = within(toolbar).getByTestId('chat-style-selector');

        expectPrecedes(model, effort);
        expectPrecedes(effort, style);
    });

    it('orders the inline toolbar effort · style in effort-tier mode', async () => {
        mockChatStyleEnabled.value = true;
        mockEffortLevelsEnabled.value = true;
        mockEffortTiers.value = {
            low: { model: 'gpt-5-mini', reasoningEffort: 'low' },
            medium: { model: 'gpt-5.4', reasoningEffort: 'medium' },
            high: { model: 'gpt-5.4', reasoningEffort: 'high' },
        };
        render(<NewChatArea workspaceId="ws-1" />);
        await waitFor(() => expect(screen.getByTestId('effort-tier-selector')).toBeTruthy());

        const toolbar = screen.getByTestId('chat-input-toolbar');
        const effort = within(toolbar).getByTestId('effort-tier-selector');
        const style = within(toolbar).getByTestId('chat-style-selector');

        expect(within(toolbar).queryByTestId('model-picker-chip')).toBeNull();
        expectPrecedes(effort, style);
    });
});


function makeFilePathDataTransfer(paths: string[], workspaceId = 'ws-1') {
    const payload = { kind: FILE_PATH_DRAG_KIND, version: 1, workspaceId, paths };
    return {
        types: [FILE_PATH_DRAG_MIME, 'text/plain'],
        dropEffect: 'none',
        getData: vi.fn((format: string) => (format === FILE_PATH_DRAG_MIME ? JSON.stringify(payload) : paths.join('\n'))),
    };
}

describe('NewChatArea — Explorer file-path drops (AC-02/AC-03)', () => {
    it('inserts the backticked path at the caret with one trailing space', async () => {
        render(<NewChatArea workspaceId="ws-1" />);
        await act(async () => {});

        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        fireEvent.change(input, { target: { value: 'explain hello', selectionStart: 8 } });

        fireEvent.drop(screen.getByTestId('chat-input-stack'), {
            dataTransfer: makeFilePathDataTransfer(['packages/coc/src/foo.ts']),
        });

        expect(input.value).toBe('explain `packages/coc/src/foo.ts` hello');
        expect(screen.queryByTestId('new-chat-session-context-error')).toBeNull();
    });

    it('appends at the end when the composer was never focused', async () => {
        render(<NewChatArea workspaceId="ws-1" />);
        await act(async () => {});

        fireEvent.drop(screen.getByTestId('chat-input-stack'), {
            dataTransfer: makeFilePathDataTransfer(['docs/a.md', 'docs/b.md']),
        });

        const input = screen.getByTestId('new-chat-input') as HTMLInputElement;
        expect(input.value).toBe('`docs/a.md` `docs/b.md` ');
    });

    it('does not attach context or show an unsupported-payload error for a file-path drop', async () => {
        mockSessionContextAttachmentsEnabled.value = false;
        render(<NewChatArea workspaceId="ws-1" />);
        await act(async () => {});

        fireEvent.drop(screen.getByTestId('chat-input-stack'), {
            dataTransfer: makeFilePathDataTransfer(['a.ts']),
        });

        expect(screen.queryByTestId('attached-session-context-chip')).toBeNull();
        expect(screen.queryByTestId('new-chat-session-context-error')).toBeNull();
    });

    it('shows the drop hint while a file-path drag is over the composer', async () => {
        mockSessionContextAttachmentsEnabled.value = false;
        render(<NewChatArea workspaceId="ws-1" />);
        await act(async () => {});

        const dataTransfer = makeFilePathDataTransfer(['a.ts']);
        fireEvent.dragEnter(screen.getByTestId('chat-input-stack'), { dataTransfer });

        expect(dataTransfer.dropEffect).toBe('copy');
        expect(screen.getByTestId('session-context-drop-hint')).toBeTruthy();

        fireEvent.dragLeave(screen.getByTestId('chat-input-stack'), { dataTransfer });
        expect(screen.queryByTestId('session-context-drop-hint')).toBeNull();
    });
});

// Use the real changed-files producer and its actual DataTransfer with the initial composer.
vi.mock('../../../../src/server/spa/client/react/features/git/diff/FileDiffPanel', () => ({ FileDiffPanel: () => null }));
import { GitFileReview } from '../../../../src/server/spa/client/react/features/git/diff/GitFileReview';
import { createCommitDiffSource } from '../../../../src/server/spa/client/react/features/git/diff/diffSource';
import { buildRemoteCloneKey } from '../../../../src/server/spa/client/react/repos/cloneIdentity';
import { parseAttachedSessionContextBlocks } from '../../../../src/server/spa/client/react/features/chat/hooks/useAttachedContext';

describe('Changed-files sidebar → initial chat', () => {
    it.each([false, true])('attaches and sends a reviewed member file (remote=%s)', async remote => {
        mockSessionContextAttachmentsEnabled.value = true;
        const hash = 'a'.repeat(40);
        const owner = remote ? buildRemoteCloneKey('file-server', 'ws-member') : 'ws-member';
        const destination = remote ? buildRemoteCloneKey('file-server', 'ws-1') : 'ws-1';
        if (remote) registerCloneBaseUrls(['ws-member', 'ws-1'].map(workspaceId => ({ workspaceId, serverId: 'file-server', baseUrl: 'https://files.example' })));
        await act(async () => { render(<>
            <GitFileReview workspaceId="ws-member" attachmentDestinationId={owner} comparisonKey={hash}
                files={[{ path: 'src/index.ts', status: 'M' }]}
                source={createCommitDiffSource('ws-member', hash, { routingTarget: remote ? owner : null })} />
            <NewChatArea workspaceId="ws-1" sourceSelectionId={destination} />
        </>); });
        const store = new Map<string, string>();
        const dataTransfer = {
            effectAllowed: 'none', dropEffect: 'none',
            setData: (key: string, value: string) => store.set(key, value),
            getData: (key: string) => store.get(key) ?? '',
            get types() { return [...store.keys()]; },
        };
        fireEvent.dragStart(document.querySelector('[data-file-path="src/index.ts"]')!, { dataTransfer });
        expect(dataTransfer.effectAllowed).toBe('copy');
        const target = screen.getByTestId('chat-input-stack');
        fireEvent.dragOver(target, { dataTransfer });
        expect(dataTransfer.dropEffect).toBe('copy');
        expect(screen.getByTestId('session-context-drop-hint')).toBeTruthy();
        fireEvent.drop(target, { dataTransfer });
        expect(await screen.findByTestId('attached-git-file-context-chip')).toBeTruthy();
        fireEvent.drop(target, { dataTransfer });
        expect(screen.getAllByTestId('attached-git-file-context-chip')).toHaveLength(1);
        expect(screen.getByTestId('new-chat-session-context-error').textContent).toContain('already attached');
        // Remove/re-drop clears the duplicate error and preserves normal removable chips.
        fireEvent.click(screen.getByTestId('attached-context-remove'));
        expect(screen.queryByTestId('attached-git-file-context-chip')).toBeNull();
        fireEvent.drop(target, { dataTransfer });
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Explain this file' } });
        fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        await waitFor(() => expect(mockEnqueueTask).toHaveBeenCalled());
        const prompt = mockEnqueueTask.mock.calls.at(-1)![0].payload.prompt;
        expect(parseAttachedSessionContextBlocks(prompt).pointerContexts[0]).toMatchObject({
            kind: 'git-file', sourceWorkspaceId: 'ws-member', sourceRoutingRef: remote ? owner : null,
            filePath: 'src/index.ts', revision: hash, side: 'head',
        });
        expect(prompt).toContain('Read the entire file at the exact revision and path');
        expect(mockEnqueueBaseUrls.at(-1)).toBe(remote ? 'https://files.example' : undefined);
    });
});

const { workingChangesDrag } = vi.hoisted(() => ({ workingChangesDrag: { changes: [] as any[] } }));
vi.mock('../../../../src/server/spa/client/react/features/git/working-tree/WorkingTreeFileDiff', () => ({ WorkingTreeFileDiff: () => null }));
import { WorkingTree } from '../../../../src/server/spa/client/react/features/git/working-tree/WorkingTree';
import { WorkingTreeAllFilesDiff } from '../../../../src/server/spa/client/react/features/git/working-tree/WorkingTreeAllFilesDiff';

describe.each(['all', 'sidebar'] as const)('working changes %s → initial composer', view => {
    it.each([false, true])('sends the renamed member working file with exact owner (remote=%s)', async remote => {
        mockSessionContextAttachmentsEnabled.value = true;
        const member = 'ws-member';
        const owner = remote ? buildRemoteCloneKey('working-server', member) : member;
        const destination = remote ? buildRemoteCloneKey('working-server', 'ws-1') : 'ws-1';
        // Colliding remote IDs must not steal an explicitly local source or destination.
        registerCloneBaseUrls([member, 'ws-1'].map(workspaceId => ({ workspaceId, serverId: 'working-server', baseUrl: 'https://working.example' })));
        workingChangesDrag.changes = [{ filePath: '/member/src/renamed.ts', oldPath: '/member/src/old.ts',
            repositoryRoot: '/member', repositoryName: 'member', status: 'R100', stage: 'staged' }];
        await act(async () => { render(<>
            {view === 'all'
                ? <WorkingTreeAllFilesDiff workspaceId={member} attachmentDestinationId={owner} repoRoot="/member" />
                : <WorkingTree workspaceId={member} attachmentDestinationId={owner} repoRoot="/member" />}
            <WorkspaceOwnerContext.Provider value={{ workspaceId: 'ws-1', selectionId: destination, baseUrl: remote ? 'https://working.example' : undefined }}>
                <NewChatArea workspaceId="ws-1" sourceSelectionId={destination} />
            </WorkspaceOwnerContext.Provider>
        </>); });
        const row = view === 'all'
            ? screen.getByRole('complementary', { name: 'Changed files' }).querySelector('[data-file-path]')!
            : screen.getByTestId('working-tree-file-row-src/renamed.ts');
        const store = new Map<string, string>();
        const dataTransfer = {
            effectAllowed: 'none', dropEffect: 'none',
            setData: (key: string, value: string) => store.set(key, value),
            getData: (key: string) => store.get(key) ?? '',
            get types() { return [...store.keys()]; },
        };
        fireEvent.dragStart(row, { dataTransfer });
        expect(dataTransfer.effectAllowed).toBe('copy');
        const target = screen.getByTestId('chat-input-stack');
        fireEvent.dragOver(target, { dataTransfer });
        expect(screen.getByTestId('session-context-drop-hint')).toBeTruthy();
        fireEvent.drop(target, { dataTransfer });
        expect(await screen.findByTestId('attached-git-file-context-chip')).toBeTruthy();
        fireEvent.drop(target, { dataTransfer });
        expect(screen.getAllByTestId('attached-git-file-context-chip')).toHaveLength(1);
        expect(screen.getByTestId('new-chat-session-context-error').textContent).toContain('already attached');
        fireEvent.click(screen.getByTestId('attached-context-remove'));
        fireEvent.drop(target, { dataTransfer });
        fireEvent.change(screen.getByTestId('new-chat-input'), { target: { value: 'Explain this working file' } });
        fireEvent.click(screen.getByTestId('new-chat-send-btn'));
        await waitFor(() => expect(mockEnqueueTask).toHaveBeenCalled());
        const prompt = mockEnqueueTask.mock.calls.at(-1)![0].payload.prompt;
        const pointer = parseAttachedSessionContextBlocks(prompt).pointerContexts[0];
        expect(pointer).toMatchObject({ kind: 'git-file', sourceWorkspaceId: member,
            sourceRoutingRef: remote ? owner : null, filePath: 'src/renamed.ts', side: 'working-tree' });
        expect(pointer.revision).toBeUndefined();
        expect(prompt).toContain('read the current file at path');
        expect(prompt).toContain('If unavailable, report it.');
        expect(mockEnqueueBaseUrls.at(-1)).toBe(remote ? 'https://working.example' : undefined);
    });
});
