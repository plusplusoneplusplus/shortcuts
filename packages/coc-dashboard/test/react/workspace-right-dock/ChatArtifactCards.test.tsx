/**
 * Artifact cards under a turn and the chat header's "Artifacts (N)" menu open
 * the artifact's Artifact tab in the panel showing this chat, and stay
 * informational when no panel shows it.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import type { ClientConversationTurn } from '../../../src/react/types/dashboard';
import { TurnArtifactCards } from '../../../src/react/shared/ArtifactCard';
import { ChatArtifactsMenu } from '../../../src/react/features/chat/ChatArtifactsMenu';
import {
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

beforeEach(() => { localStorage.clear(); clearUnifiedPanelState(); });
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
});

describe('ChatArtifactsMenu', () => {
    it('hides itself for chats without artifacts', () => {
        withHost(null, <ChatArtifactsMenu turns={[{ role: 'user', content: 'hi', timeline: [] }]} workspaceId="ws-1" chatId="task-A" />);
        expect(screen.queryByTestId('chat-artifacts-button')).toBeNull();
    });

    it('counts each artifact once and opens the picked one', async () => {
        const turns = [
            writeTurn({ artifactId: 'plan-1', title: 'Rollout plan', kind: 'markdown', revision: 1 }),
            writeTurn({ artifactId: 'page-1', title: 'Demo page', kind: 'html', revision: 1 }),
            writeTurn({ artifactId: 'plan-1', title: 'Rollout plan', kind: 'markdown', revision: 2 }),
        ];
        withHost({ workspaceId: 'ws-1', chatId: 'task-A' }, <ChatArtifactsMenu turns={turns} workspaceId="ws-1" chatId="task-A" />);
        const button = screen.getByTestId('chat-artifacts-button');
        expect(button).toHaveTextContent('Artifacts (2)');
        fireEvent.click(button);
        const cards = screen.getAllByTestId('artifact-card');
        expect(cards.map(card => card.textContent)).toEqual([
            expect.stringContaining('Rollout plan'), expect.stringContaining('Demo page'),
        ]);
        await act(async () => { fireEvent.click(cards[1]); });
        expect(screen.queryByTestId('chat-artifacts-menu')).toBeNull();
        expect(visibleTabs(readUnifiedPanelState('ws-1'), 'task-A')[0]).toMatchObject({ browserUrl: 'coc://artifact/page-1' });
    });

    it('closes on Escape and explains when no panel shows the chat', () => {
        withHost(null, <ChatArtifactsMenu turns={[writeTurn({ artifactId: 'plan-1', title: 'P', kind: 'markdown', revision: 1 })]} workspaceId="ws-1" chatId="task-A" />);
        fireEvent.click(screen.getByTestId('chat-artifacts-button'));
        expect(screen.getByTestId('chat-artifacts-menu')).toHaveTextContent('Open the right panel');
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('chat-artifacts-menu')).toBeNull();
    });
});
