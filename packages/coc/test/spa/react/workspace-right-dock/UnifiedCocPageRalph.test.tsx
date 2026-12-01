/**
 * The `coc://ralph/<sessionId>` page renders the existing Ralph status pane for
 * the page's owner workspace, and its Close closes the web tab.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../../src/server/spa/client/react/features/chat/RalphWorkflowPaneContainer', () => ({
    RalphWorkflowPaneContainer: (props: { workspaceId: string; sessionId: string; selectedProcessId?: string | null; onClose?: () => void; onSelectIteration?: (id: string) => void }) => (
        <div data-testid="ralph-pane" data-workspace={props.workspaceId} data-session={props.sessionId} data-selected={props.selectedProcessId ?? ''}>
            <button onClick={props.onClose}>Close</button>
            <button onClick={() => props.onSelectIteration?.('queue_iter-2')}>Iteration 2</button>
        </div>
    ),
}));

import { RALPH_SELECT_ITERATION_EVENT } from '../../../../src/server/spa/client/react/features/chat/ralphIterationSelect';
import { UnifiedCocPage } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/UnifiedCocPage';

afterEach(cleanup);

describe('UnifiedCocPage ralph', () => {
    it('shows the session pane for the owner workspace and closes the tab on Close', () => {
        const onClose = vi.fn();
        render(<UnifiedCocPage
            page={{ kind: 'ralph', ownerWorkspaceId: 'member-1', ownerRoutingRef: null, sessionId: 'ralph-1' }}
            active
            terminalOpenRequest={0}
            selectItemRequest={null}
            onTodoSelectionChange={() => {}}
            onClose={onClose}
        />);
        const pane = screen.getByTestId('ralph-pane');
        expect(pane.dataset.workspace).toBe('member-1');
        expect(pane.dataset.session).toBe('ralph-1');
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('asks the owning chat tab to open a clicked iteration in the main pane', () => {
        const events: unknown[] = [];
        const listener = (e: Event) => events.push((e as CustomEvent).detail);
        window.addEventListener(RALPH_SELECT_ITERATION_EVENT, listener);
        render(<UnifiedCocPage
            page={{ kind: 'ralph', ownerWorkspaceId: 'member-1', ownerRoutingRef: null, sessionId: 'ralph-1' }}
            active
            terminalOpenRequest={0}
            selectItemRequest={null}
            onTodoSelectionChange={() => {}}
        />);
        fireEvent.click(screen.getByRole('button', { name: 'Iteration 2' }));
        window.removeEventListener(RALPH_SELECT_ITERATION_EVENT, listener);
        expect(events).toEqual([{ ownerWorkspaceId: 'member-1', sessionId: 'ralph-1', processId: 'queue_iter-2' }]);
    });

    it('passes the main pane chat so the pane can highlight its iteration', () => {
        render(<UnifiedCocPage
            page={{ kind: 'ralph', ownerWorkspaceId: 'member-1', ownerRoutingRef: null, sessionId: 'ralph-1' }}
            active
            terminalOpenRequest={0}
            selectItemRequest={null}
            onTodoSelectionChange={() => {}}
            selectedChatId="queue_iter-2"
        />);
        expect(screen.getByTestId('ralph-pane').dataset.selected).toBe('queue_iter-2');
    });
});
