// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { RichEditorCore } from '../../../src/react/features/notes/editor/RichEditorCore';
import { UnifiedTabView } from '../../../src/react/features/repo-detail/unified-right-panel/UnifiedTabView';
import { clearPasteSnapshots, mermaidOpenInput, pasteOpenInput, storePasteSnapshot } from '../../../src/react/features/repo-detail/unified-right-panel/unifiedPasteTabs';

vi.mock('../../../src/react/hooks/useLinkHandlers', () => ({ useLinkHandlers: () => [{}] }));
const copy = vi.fn().mockResolvedValue(undefined);
vi.mock('../../../src/react/utils/format', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/react/utils/format')>(),
    copyToClipboard: (content: string) => copy(content),
}));
beforeEach(() => { clearPasteSnapshots(); copy.mockClear(); });
afterEach(() => { cleanup(); clearPasteSnapshots(); });

function mountPaste(content: string) {
    const descriptor = pasteOpenInput(content, {
        ownerWorkspaceId: 'remote-member', ownerRoutingRef: 'remote:member', chatId: 'chat-1',
    });
    storePasteSnapshot('group', descriptor.resourceId, content);
    const dirty = vi.fn();
    const save = vi.fn();
    return { ...render(<UnifiedTabView tab={{ ...descriptor, id: 'paste-tab' }}
        scopeWorkspaceId="group" onClose={vi.fn()} onDirtyChange={dirty} onRegisterSave={save} />), dirty, save };
}

describe('paste tab read-only markdown', () => {
    it('renders rich markdown from the panel scope and copies the exact snapshot', async () => {
        const raw = '# Pasted heading\n\n- first\n- second\n\n```js\nconst x = 1;\n```\n';
        const { container, dirty, save } = mountPaste(raw);
        await screen.findByRole('heading', { name: 'Pasted heading', level: 1 });
        expect(container.querySelector('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
        expect(container.querySelectorAll('li')).toHaveLength(2);
        expect(container.querySelector('pre code')?.textContent).toContain('const x = 1;');
        expect(screen.queryByLabelText('Code block language')).toBeNull();
        expect(screen.queryByRole('toolbar')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Copy full content' }));
        await waitFor(() => expect(copy).toHaveBeenCalledWith(raw));
        expect(await screen.findByText('Copied')).toBeTruthy();
        expect(dirty).not.toHaveBeenCalled();
        expect(save).not.toHaveBeenCalled();
    });

    it('keeps image sizing fixed on hover and double click', async () => {
        const { container } = mountPaste('<img src="https://example.com/image.png" width="123" alt="paste image">');
        const image = await screen.findByAltText('paste image');
        fireEvent.mouseEnter(image.parentElement!);
        fireEvent.doubleClick(image.parentElement!);
        expect(container.querySelector('.image-resize-handle')).toBeNull();
        expect(image).toHaveAttribute('width', '123');
    });

    it('renders plain and empty content', async () => {
        const first = mountPaste('plain pasted text');
        await screen.findByText('plain pasted text');
        first.unmount();
        const { container } = mountPaste('');
        await waitFor(() => expect(container.querySelector('.ProseMirror')).toHaveAttribute('contenteditable', 'false'));
        fireEvent.click(screen.getByRole('button', { name: 'Copy full content' }));
        await waitFor(() => expect(copy).toHaveBeenCalledWith(''));
    });

    it('does not read another panel scope', () => {
        const descriptor = pasteOpenInput('private text', { ownerWorkspaceId: 'member', chatId: 'chat' });
        storePasteSnapshot('other-group', descriptor.resourceId, 'private text');
        render(<UnifiedTabView tab={{ ...descriptor, id: 'paste-tab' }} scopeWorkspaceId="group" onClose={vi.fn()} />);
        expect(screen.getByText('This pasted text is no longer available.')).toBeTruthy();
        expect(screen.queryByRole('button', { name: 'Copy full content' })).toBeNull();
    });

    it('keeps notes editable by default and supports read-only changes without updates', async () => {
        let editor: Editor | undefined;
        const ready = (value: Editor) => { editor = value; };
        const change = vi.fn();
        const { container, rerender } = render(<RichEditorCore onEditorReady={ready} onChange={change} />);
        await waitFor(() => expect(container.querySelector('.ProseMirror')).toHaveAttribute('contenteditable', 'true'));
        rerender(<RichEditorCore readOnly onEditorReady={ready} onChange={change} />);
        await waitFor(() => expect(container.querySelector('.ProseMirror')).toHaveAttribute('contenteditable', 'false'));
        act(() => { editor!.commands.setContent('<p>snapshot</p>'); });
        expect(change).not.toHaveBeenCalled();
        rerender(<RichEditorCore onEditorReady={ready} onChange={change} />);
        await waitFor(() => expect(container.querySelector('.ProseMirror')).toHaveAttribute('contenteditable', 'true'));
        act(() => { editor!.commands.setContent('<p>editable note</p>'); });
        expect(change).toHaveBeenCalled();
    });
});

describe('Mermaid diagram tab', () => {
    // jsdom has no matchMedia, which the loader asks when the page names no theme.
    beforeEach(() => { document.documentElement.setAttribute('data-theme', 'light'); });
    afterEach(() => {
        delete (globalThis as any).mermaid;
        document.documentElement.removeAttribute('data-theme');
    });

    it('renders the stored diagram with the Mermaid toolbar and no paste actions', async () => {
        (globalThis as any).mermaid = {
            initialize: vi.fn(),
            run: vi.fn(async ({ nodes }: { nodes: NodeListOf<Element> }) => {
                nodes.forEach(node => { node.innerHTML = '<svg viewBox="0 0 400 200"></svg>'; });
            }),
        };
        const source = 'graph TD\n  A --> B';
        const descriptor = mermaidOpenInput(source, { ownerWorkspaceId: 'member', chatId: 'chat-1' });
        storePasteSnapshot('group', descriptor.resourceId, source);
        const { container } = render(<UnifiedTabView tab={{ ...descriptor, id: 'mermaid-tab' }}
            scopeWorkspaceId="group" onClose={vi.fn()} />);
        const tab = screen.getByTestId('unified-mermaid-tab');
        await waitFor(() => expect(tab.querySelector('.mermaid-container[data-mermaid-ready]')).toBeTruthy());
        expect(tab.querySelector('.task-mermaid-source-view code')?.textContent).toBe(source);
        expect(tab.querySelector('.task-mermaid-svg-wrapper svg')).toBeTruthy();
        // No chat panel host here, so the diagram cannot reopen itself.
        expect((tab.querySelector('.task-mermaid-open-panel') as HTMLButtonElement).hidden).toBe(true);
        expect(screen.queryByRole('button', { name: 'Copy full content' })).toBeNull();
        expect(container.querySelector('.ProseMirror')).toBeNull();
    });

    it('reports a missing diagram snapshot', () => {
        const descriptor = mermaidOpenInput('graph TD', { ownerWorkspaceId: 'member', chatId: 'chat' });
        render(<UnifiedTabView tab={{ ...descriptor, id: 'mermaid-tab' }} scopeWorkspaceId="group" onClose={vi.fn()} />);
        expect(screen.getByText('This diagram is no longer available.')).toBeTruthy();
    });
});
