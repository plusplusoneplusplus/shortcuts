/**
 * Artifact cards under a turn and the chat header's merged "Artifacts" menu
 * (artifacts + references) open the artifact's Artifact tab in the panel
 * showing this chat. Turn cards stay informational when no panel shows it; the
 * header menu opens a viewer dialog instead.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import type { ClientConversationTurn } from '../../../src/react/types/dashboard';
import { TurnArtifactCards } from '../../../src/react/shared/ArtifactCard';

const { mockBreakpoint } = vi.hoisted(() => ({ mockBreakpoint: { isMobile: false } }));
vi.mock('../../../src/react/hooks/ui/useBreakpoint', () => ({ useBreakpoint: () => mockBreakpoint }));
vi.mock('../../../src/react/ui/BottomSheet', () => ({
    BottomSheet: ({ isOpen, title, children }: any) => isOpen ? <div data-testid="bottomsheet-mock" data-title={title}>{children}</div> : null,
}));
vi.mock('../../../src/react/features/canvas/CanvasPanel', () => ({
    CanvasPanel: ({ workspaceId, canvasId }: any) => <div data-testid="canvas-panel-mock" data-ws={workspaceId} data-canvas={canvasId} />,
}));

import { ChatArtifactsMenu } from '../../../src/react/features/chat/ChatArtifactsMenu';
import { computePopoverPlacement } from '../../../src/react/ui/ReferenceList';
import {
    CanvasTabGuestProvider,
    UnifiedPanelHostProvider,
    type UnifiedPanelHost,
} from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelHost';
import { clearUnifiedPanelState, readUnifiedPanelState } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelStore';
import { visibleTabs } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';

const plan = { artifactId: 'plan-1', title: 'Rollout plan', kind: 'markdown', revision: 1 };
const shot = { artifactId: 'shot-1', title: 'Screenshot', kind: 'image', revision: 2 };

function writeTurn(result: object): ClientConversationTurn {
    return {
        role: 'assistant', content: '',
        timeline: [{
            type: 'tool-complete', timestamp: '',
            toolCall: { id: 't', toolName: 'write_artifact', args: {}, status: 'completed', result: JSON.stringify({ success: true, ...result }) },
        }],
    };
}

function withHost(host: UnifiedPanelHost | null, node: React.ReactNode) {
    return render(<UnifiedPanelHostProvider host={host}>{node}</UnifiedPanelHostProvider>);
}

beforeEach(() => { localStorage.clear(); clearUnifiedPanelState(); mockBreakpoint.isMobile = false; });
afterEach(() => { cleanup(); clearUnifiedPanelState(); localStorage.clear(); });

describe('TurnArtifactCards', () => {
    it('opens the Artifact tab for this chat on click', async () => {
        withHost({ workspaceId: 'ws-1', chatId: 'task-A' },
            <TurnArtifactCards artifacts={[plan]} content="Done." workspaceId="ws-1" chatId="task-A" />);
        const card = screen.getByTestId('artifact-card');
        expect(card).toHaveTextContent('Rollout plan');
        expect(card).toHaveTextContent('Document');
        await act(async () => { fireEvent.click(card); });
        expect(visibleTabs(readUnifiedPanelState('ws-1'), 'task-A')[0]).toMatchObject({
            kind: 'browser', browserUrl: 'coc://artifact/plan-1', browserChatId: 'task-A', label: 'Rollout plan',
        });
    });

    it('skips artifacts the turn already embeds and keeps the latest write of each', () => {
        withHost({ workspaceId: 'ws-1', chatId: 'task-A' }, (
            <TurnArtifactCards
                artifacts={[plan, { ...plan, revision: 3 }, shot]}
                content="Here it is: artifact://shot-1"
                workspaceId="ws-1" chatId="task-A"
            />
        ));
        const cards = screen.getAllByTestId('artifact-card');
        expect(cards.map(card => card.getAttribute('data-artifact-id'))).toEqual(['plan-1']);
        expect(cards[0]).toHaveTextContent('rev 3');
    });

    it('is informational when the panel shows another chat or none', () => {
        for (const host of [null, { workspaceId: 'ws-1', chatId: 'task-B' }]) {
            withHost(host, <TurnArtifactCards artifacts={[plan]} content="" workspaceId="ws-1" chatId="task-A" />);
            expect(screen.getByTestId('artifact-card').tagName).toBe('DIV');
            expect(screen.queryByText('Open ↗')).toBeNull();
            cleanup();
        }
    });

    // A project thread opened inside the panel's Threads tab has no host of its
    // own (host={null}), but its artifacts still open as tabs of the chat the
    // panel shows — the regression where they had become inert.
    it('opens a panel-embedded thread\'s artifact as a tab of the panel\'s chat', async () => {
        render(
            <UnifiedPanelHostProvider host={null}>
                <CanvasTabGuestProvider guest={{ chatId: 'thread-1', host: { workspaceId: 'ws-1', chatId: 'orchestrator' } }}>
                    <TurnArtifactCards artifacts={[plan]} content="" workspaceId="ws-1" chatId="thread-1" />
                </CanvasTabGuestProvider>
            </UnifiedPanelHostProvider>,
        );
        const card = screen.getByTestId('artifact-card');
        expect(card.tagName).toBe('BUTTON');
        await act(async () => { fireEvent.click(card); });
        expect(visibleTabs(readUnifiedPanelState('ws-1'), 'orchestrator')[0]).toMatchObject({
            kind: 'browser', browserUrl: 'coc://artifact/plan-1', browserChatId: 'orchestrator', label: 'Rollout plan',
        });
    });

    it('stays informational for a chat other than the embedded thread', () => {
        render(
            <CanvasTabGuestProvider guest={{ chatId: 'thread-1', host: { workspaceId: 'ws-1', chatId: 'orchestrator' } }}>
                <TurnArtifactCards artifacts={[plan]} content="" workspaceId="ws-1" chatId="thread-2" />
            </CanvasTabGuestProvider>,
        );
        expect(screen.getByTestId('artifact-card').tagName).toBe('DIV');
    });
});

const planTurn = writeTurn({ artifactId: 'plan-1', title: 'Rollout plan', kind: 'markdown', revision: 1 });

describe('ChatArtifactsMenu', () => {
    it('hides itself for chats without artifacts or references', () => {
        withHost(null, <ChatArtifactsMenu turns={[{ role: 'user', content: 'hi', timeline: [] }]} workspaceId="ws-1" chatId="task-A" />);
        expect(screen.queryByTestId('chat-artifacts-button')).toBeNull();
    });

    it('counts each artifact once and opens the picked one in the panel', async () => {
        const turns = [
            planTurn,
            writeTurn({ artifactId: 'page-1', title: 'Demo page', kind: 'html', revision: 1 }),
            writeTurn({ artifactId: 'plan-1', title: 'Rollout plan', kind: 'markdown', revision: 2 }),
        ];
        withHost({ workspaceId: 'ws-1', chatId: 'task-A' }, <ChatArtifactsMenu turns={turns} workspaceId="ws-1" chatId="task-A" />);
        const button = screen.getByTestId('chat-artifacts-button');
        expect(button).toHaveTextContent('Artifacts2');
        fireEvent.click(button);
        expect(screen.queryByTestId('chat-references-section')).toBeNull();
        const cards = screen.getAllByTestId('artifact-card');
        expect(cards.map(card => card.textContent)).toEqual([
            expect.stringContaining('Rollout plan'), expect.stringContaining('Demo page'),
        ]);
        await act(async () => { fireEvent.click(cards[1]); });
        expect(screen.queryByTestId('chat-artifacts-menu')).toBeNull();
        expect(screen.queryByTestId('chat-artifact-viewer')).toBeNull();
        expect(visibleTabs(readUnifiedPanelState('ws-1'), 'task-A')[0]).toMatchObject({ browserUrl: 'coc://artifact/page-1' });
    });

    it('lists artifacts and references in one menu with a combined count', () => {
        withHost(null, (
            <ChatArtifactsMenu turns={[planTurn]} workspaceId="ws-1" chatId="task-A"
                planPath="/plans/plan.md" files={[{ filePath: '/src/a.ts' }, { filePath: '/plans/plan.md' }]} />
        ));
        const button = screen.getByTestId('chat-artifacts-button');
        expect(button).toHaveTextContent('Artifacts3');
        fireEvent.click(button);
        const menu = screen.getByTestId('chat-artifacts-menu');
        expect(menu.parentElement).toBe(document.body);
        expect(menu.className).toContain('fixed');
        expect(screen.getByTestId('chat-artifacts-section')).toHaveTextContent('Artifacts · 1');
        const refs = screen.getByTestId('chat-references-section');
        expect(refs).toHaveTextContent('References · 2');
        const link = refs.querySelector('[data-full-path="/plans/plan.md"]');
        expect(link?.className).toContain('file-path-link');
        expect(link?.closest('[data-ws-id]')?.getAttribute('data-ws-id')).toBe('ws-1');
        expect(refs.querySelector('[data-full-path="/src/a.ts"]')).not.toBeNull();
    });

    it('shows only references when the chat wrote no artifacts', () => {
        withHost(null, <ChatArtifactsMenu turns={[]} workspaceId="ws-1" chatId="task-A" planPath="/plans/plan.md" />);
        fireEvent.click(screen.getByTestId('chat-artifacts-button'));
        expect(screen.queryByTestId('chat-artifacts-section')).toBeNull();
        expect(screen.getByTestId('chat-references-section')).toBeTruthy();
    });

    it('opens the artifact in a viewer dialog when no panel shows the chat', async () => {
        for (const host of [null, { workspaceId: 'ws-1', chatId: 'task-B' }]) {
            withHost(host, <ChatArtifactsMenu turns={[planTurn]} workspaceId="ws-1" chatId="task-A" />);
            fireEvent.click(screen.getByTestId('chat-artifacts-button'));
            await act(async () => { fireEvent.click(screen.getByTestId('artifact-card')); });
            expect(screen.queryByTestId('chat-artifacts-menu')).toBeNull();
            const panel = screen.getByTestId('canvas-panel-mock');
            expect(panel.getAttribute('data-ws')).toBe('ws-1');
            expect(panel.getAttribute('data-canvas')).toBe('plan-1');
            expect(visibleTabs(readUnifiedPanelState('ws-1'), 'task-A')).toHaveLength(0);
            cleanup();
        }
    });

    it('closes on Escape, outside clicks and when a reference opens', () => {
        withHost(null, <ChatArtifactsMenu turns={[planTurn]} workspaceId="ws-1" chatId="task-A" planPath="/p.md" />);
        const button = screen.getByTestId('chat-artifacts-button');
        fireEvent.click(button);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('chat-artifacts-menu')).toBeNull();

        fireEvent.click(button);
        fireEvent.mouseDown(screen.getByTestId('chat-artifacts-menu'));
        expect(screen.getByTestId('chat-artifacts-menu')).toBeTruthy();
        fireEvent.mouseDown(document.body);
        expect(screen.queryByTestId('chat-artifacts-menu')).toBeNull();

        fireEvent.click(button);
        act(() => { window.dispatchEvent(new Event('coc-open-markdown-review')); });
        expect(screen.queryByTestId('chat-artifacts-menu')).toBeNull();
    });

    it('uses a bottom sheet on mobile', () => {
        mockBreakpoint.isMobile = true;
        withHost(null, <ChatArtifactsMenu turns={[planTurn]} workspaceId="ws-1" chatId="task-A" planPath="/p.md" />);
        fireEvent.click(screen.getByTestId('chat-artifacts-button'));
        const sheet = screen.getByTestId('bottomsheet-mock');
        expect(sheet.getAttribute('data-title')).toBe('Artifacts (2)');
        expect(sheet.querySelector('[data-testid="chat-artifacts-menu"]')).not.toBeNull();
    });
});

describe('computePopoverPlacement', () => {
    it('right-aligns the panel under the trigger', () => {
        expect(computePopoverPlacement({ bottom: 48, right: 760 }, 400, 1024)).toEqual({ top: 55, left: 360 });
    });

    it('clamps inside both viewport margins', () => {
        expect(computePopoverPlacement({ bottom: 48, right: 100 }, 400, 1024).left).toBe(12);
        expect(computePopoverPlacement({ bottom: 48, right: 1024 }, 400, 1024).left).toBe(1024 - 400 - 12);
    });
});
