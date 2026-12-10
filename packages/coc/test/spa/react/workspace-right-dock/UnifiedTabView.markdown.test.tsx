// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UnifiedTabView } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/UnifiedTabView';
import type { UnifiedPanelTab } from '../../../../src/server/spa/client/react/features/repo-detail/unified-right-panel/unifiedPanelTabsModel';

vi.mock('../../../../src/server/spa/client/react/features/repo-detail/explorer/PreviewPane', () => ({
    PreviewPane: ({ repoId, routingRef, filePath, markdownPreview, revealBinary, revealLine }: {
        repoId: string;
        routingRef?: string | null;
        filePath: string;
        markdownPreview?: boolean;
        revealBinary?: boolean;
        revealLine?: number;
    }) => (
        <div data-testid="panel-file" data-repo={repoId} data-route={routingRef}
            data-path={filePath} data-preview={String(markdownPreview)} data-reveal-binary={String(revealBinary)}
            data-line={revealLine} />
    ),
}));

const file: UnifiedPanelTab = {
    id: 'file-1',
    kind: 'file',
    ownerWorkspaceId: 'ws-member',
    ownerRoutingRef: 'remote:member',
    chatId: 'chat-1',
    resourceId: 'README.md',
    label: 'README.md',
};

describe('unified Markdown file tabs', () => {
    it('renders the Markdown preview and retains the concrete file owner', () => {
        render(<UnifiedTabView tab={file} scopeWorkspaceId="ws-group" onClose={vi.fn()} />);
        const view = screen.getByTestId('panel-file');
        expect(view).toHaveAttribute('data-preview', 'true');
        expect(view).toHaveAttribute('data-repo', 'ws-member');
        expect(view).toHaveAttribute('data-route', 'remote:member');
    });

    it('forwards repeat line navigation on the same file without replacing its view', () => {
        const { rerender } = render(
            <UnifiedTabView tab={file} scopeWorkspaceId="ws-group" onClose={vi.fn()} />,
        );
        const view = screen.getByTestId('panel-file');
        rerender(<UnifiedTabView tab={{ ...file, line: 12, revealNonce: 2 }}
            scopeWorkspaceId="ws-group" onClose={vi.fn()} />);
        expect(screen.getByTestId('panel-file')).toBe(view);
        expect(view).toHaveAttribute('data-line', '12');
        expect(view).toHaveAttribute('data-preview', 'true');
    });
});

describe('unified file-tab binary Open in Explorer', () => {
    it('offers Open in Explorer for the concrete file owner', () => {
        render(<UnifiedTabView tab={{ ...file, resourceId: 'assets/blob.bin', label: 'blob.bin' }}
            scopeWorkspaceId="ws-group" onClose={vi.fn()} />);
        const view = screen.getByTestId('panel-file');
        expect(view).toHaveAttribute('data-reveal-binary', 'true');
        expect(view).toHaveAttribute('data-repo', 'ws-member');
        expect(view).toHaveAttribute('data-route', 'remote:member');
        expect(view).toHaveAttribute('data-path', 'assets/blob.bin');
    });
});
