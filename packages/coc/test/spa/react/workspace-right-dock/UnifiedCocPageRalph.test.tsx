/**
 * The `coc://ralph/<sessionId>` page renders the existing Ralph status pane for
 * the page's owner workspace, and its Close closes the web tab.
 *
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../../src/server/spa/client/react/features/chat/RalphWorkflowPaneContainer', () => ({
    RalphWorkflowPaneContainer: (props: { workspaceId: string; sessionId: string; onClose?: () => void }) => (
        <div data-testid="ralph-pane" data-workspace={props.workspaceId} data-session={props.sessionId}>
            <button onClick={props.onClose}>Close</button>
        </div>
    ),
}));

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
});
