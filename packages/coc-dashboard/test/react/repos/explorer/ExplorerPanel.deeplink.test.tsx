import '../../language-servers/fileIdentityMock';
// @vitest-environment jsdom
/**
 * The `deepLink` prop decides whether a panel mount owns the global
 * `#repos/:id/explorer/:path` route. The Explorer sub-tab (default `true`) writes
 * it so a selection is shareable and survives a reload; a mount pointed at a
 * workspace the app is not showing — a repo group's dock, aimed at a MEMBER repo
 * — passes `false`, because that hash reads as "select that member repo" and
 * would navigate the user out of the group on every file click.
 *
 * PreviewPane is stubbed so opening a file never pulls Monaco into the graph.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';

const treeSpy = vi.fn();
const searchSpy = vi.fn();
const breakpointState = vi.hoisted(() => ({ isMobile: false }));

vi.mock('../../../../src/react/features/repo-detail/explorer/explorerApi', () => ({
    explorerApi: {
        tree: (...args: unknown[]) => treeSpy(...args),
        searchFiles: (...args: unknown[]) => searchSpy(...args),
        reveal: vi.fn(),
    },
}));

vi.mock('../../../../src/react/features/repo-detail/explorer/PreviewPane', () => ({
    PreviewPane: () => null,
}));
vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => ({
        isMobile: breakpointState.isMobile,
        isTablet: false,
        isDesktop: !breakpointState.isMobile,
        breakpoint: breakpointState.isMobile ? 'mobile' : 'desktop',
    }),
}));

import { ExplorerPanel } from '../../../../src/react/features/repo-detail/explorer/ExplorerPanel';
import { clearExplorerTreeCache } from '../../../../src/react/features/repo-detail/explorer/explorerTreeCache';
import type { TreeEntry } from '../../../../src/react/features/repo-detail/explorer/types';

const ROOT_ENTRIES: TreeEntry[] = [
    { name: 'src', type: 'dir', path: 'src', children: [{ name: 'app.ts', type: 'file', path: 'src/app.ts' }] },
    { name: 'READ ME.md', type: 'file', path: 'READ ME.md' },
];

beforeEach(() => {
    localStorage.clear();
    clearExplorerTreeCache();
    location.hash = '';
    treeSpy.mockReset();
    treeSpy.mockResolvedValue({ entries: ROOT_ENTRIES });
    searchSpy.mockReset();
    searchSpy.mockResolvedValue({ results: [] });
    breakpointState.isMobile = false;
});

async function renderPanel(props: { workspaceId: string; deepLink?: boolean }) {
    render(<ExplorerPanel mode="editor" {...props} />);
    await waitFor(() => expect(screen.getByTestId('explorer-panel')).toBeInTheDocument());
}

function clickFile(path: string) {
    act(() => {
        fireEvent.click(screen.getByTestId(`tree-node-${path}`));
    });
}

describe('ExplorerPanel deep-link ownership', () => {
    it('shows an invalid link above the Explorer split when the phone preview hides the tree', async () => {
        breakpointState.isMobile = true;
        render(<ExplorerPanel mode="editor" workspaceId="repo-alpha" />);
        await waitFor(() => expect(screen.getByTestId('tree-node-READ ME.md')).toBeInTheDocument());
        clickFile('READ ME.md');
        await waitFor(() => expect(screen.getByTestId('explorer-sidebar').style.display).toBe('none'));

        act(() => {
            window.history.replaceState(null, '', '#repos/repo-alpha/explorer/%ZZ');
            window.dispatchEvent(new HashChangeEvent('hashchange'));
        });

        const alert = screen.getByRole('alert');
        expect(alert).toHaveTextContent("This link isn't valid");
        expect(alert.parentElement).toBe(screen.getByTestId('explorer-panel'));
        expect(screen.getByTestId('explorer-sidebar').contains(alert)).toBe(false);
        expect(screen.getByTestId('explorer-sidebar').style.display).toBe('none');
    });

    it.each(['100%.md', '%ZZ'])('shows a malformed link without opening a file, then recovers: %s', async path => {
        const open = vi.fn();
        window.history.replaceState(null, '', `#repos/repo-alpha/explorer/${path}`);
        render(<ExplorerPanel mode="navigator" workspaceId="repo-alpha" onOpenFile={open} />);
        expect(await screen.findByRole('alert')).toHaveTextContent("This link isn't valid");
        expect(open).not.toHaveBeenCalled();
        act(() => {
            window.history.replaceState(null, '', '#repos/repo-alpha/explorer/100%25.md');
            window.dispatchEvent(new HashChangeEvent('hashchange'));
        });
        expect(screen.queryByRole('alert')).toBeNull();
    });

    it.each(['100%.md', '%ZZ.md', 'a%20b.md', 'a#b.md', 'a?b.md'])(
        'opens the exact encoded file name %s', async path => {
            const open = vi.fn();
            window.history.replaceState(null, '', `#repos/repo-alpha/explorer/${encodeURIComponent(path)}`);
            render(<ExplorerPanel mode="navigator" workspaceId="repo-alpha" onOpenFile={open} />);
            await waitFor(() => expect(open).toHaveBeenCalledWith({ path, name: path }, { preview: false }));
        });
    it('writes the explorer route hash on selection by default', async () => {
        await renderPanel({ workspaceId: 'repo-alpha' });

        clickFile('READ ME.md');

        expect(location.hash).toBe('#repos/repo-alpha/explorer/READ%20ME.md');
        expect(screen.getByTestId('breadcrumb-segment-0').textContent).toBe('READ ME.md');
    });

    it('writes the hash when deepLink is explicitly true', async () => {
        await renderPanel({ workspaceId: 'repo-alpha', deepLink: true });

        clickFile('src');

        expect(location.hash).toBe('#repos/repo-alpha/explorer/src');
    });

    it('leaves the hash untouched when deepLink is false', async () => {
        location.hash = '#repos/group-ai/chats';
        await renderPanel({ workspaceId: 'repo-alpha', deepLink: false });

        clickFile('READ ME.md');

        // The app stays where it was — no navigation out of the enclosing scope.
        expect(location.hash).toBe('#repos/group-ai/chats');
    });

    it('still selects the file locally when deepLink is false', async () => {
        await renderPanel({ workspaceId: 'repo-alpha', deepLink: false });

        clickFile('READ ME.md');

        expect(screen.getByTestId('breadcrumb-segment-0').textContent).toBe('READ ME.md');
        expect(location.hash).toBe('');
    });
});
