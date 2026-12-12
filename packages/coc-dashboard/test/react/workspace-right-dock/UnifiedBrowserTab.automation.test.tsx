// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnifiedBrowserTab } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedBrowserTab';
import type { CocPage } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPanelAddresses';

vi.mock('../../../src/react/shared/file-path/browser-bridge', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/shared/file-path/browser-bridge')>(),
    desktopBrowserBridge: () => undefined,
}));
vi.mock('../../../src/react/features/repo-detail/unified-right-panel/useNativeViewPlacement', () => ({ useNativeViewPlacement: vi.fn() }));
vi.mock('../../../src/react/features/repo-detail/unified-right-panel/UnifiedCocPage', () => ({
    UnifiedCocPage: ({ page }: { page: CocPage }) => <div data-testid="coc-page-body">{page.kind}</div>,
}));

afterEach(cleanup);

function tab(url: string) {
    const resolveCocPage = (address: { kind: string }): CocPage => address.kind === 'automation'
        ? { kind: 'automation', chatId: 'chat-1' } : { kind: 'settings', ownerKey: 'ws' };
    return render(<UnifiedBrowserTab tabId="tab" viewId="view" sessionKey="ws" url={url} active visible
        onNavigate={vi.fn()} onPageState={vi.fn()} resolveCocPage={resolveCocPage as never} />);
}

describe('browser tab address bar on coc:// pages', () => {
    it('hides the address bar and navigation for the Automation page', () => {
        tab('coc://automation');
        expect(screen.getByTestId('coc-page-body')).toHaveTextContent('automation');
        expect(screen.queryByTestId('browser-toolbar')).toBeNull();
        expect(screen.queryByLabelText('Address')).toBeNull();
        expect(screen.queryByLabelText('Back')).toBeNull();
    });

    it('keeps the address bar on other coc:// pages', () => {
        tab('coc://settings');
        expect(screen.getByTestId('browser-toolbar')).toBeInTheDocument();
        expect(screen.getByLabelText('Address')).toHaveValue('coc://settings');
    });
});
