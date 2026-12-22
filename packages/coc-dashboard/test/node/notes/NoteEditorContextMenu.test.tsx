// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';

// ── Mocks ───────────────────────────────────────────────────────────────────

const mockGetContent = vi.fn();
const mockSaveContent = vi.fn();

vi.mock('../../../src/react/features/notes/notesApi', () => ({
    notesApi: {
        getContent: (...args: unknown[]) => mockGetContent(...args),
        saveContent: (...args: unknown[]) => mockSaveContent(...args),
        uploadImage: vi.fn(() => Promise.resolve({ path: 'img/test.png' })),
        getGitStatus: vi.fn(() => Promise.resolve({ initialized: false })),
    },
}));

vi.mock('../../../src/react/features/notes/noteCommentsApi', () => ({
    noteCommentsApi: {
        list: vi.fn(async () => []),
        updateAnchor: vi.fn(async () => undefined),
    },
}));

vi.mock(
    '../../../src/react/features/notes/editor/noteMarkdown',
    () => ({
        openMarkdownDocument: (md: string) => ({
            html: `<p>${md}</p>`,
            toMarkdown: (html: string) => html.replace(/<\/?[^>]+>/g, ''),
        }),
        rewriteImageSrcToApi: (html: string) => html,
        rewriteImageSrcToRelative: (md: string) => md,
    }),
);

vi.mock('../../../src/react/contexts/QueueContext', () => ({
    useQueue: () => ({ state: {}, dispatch: vi.fn() }),
}));
let contextMenuProps: { position: { x: number; y: number }; items: { label: string; disabled?: boolean; onClick: () => void }[]; onClose: () => void } | null = null;

vi.mock(
    '../../../src/react/tasks/comments/ContextMenu',
    () => ({
        ContextMenu: (props: typeof contextMenuProps) => {
            contextMenuProps = props;
            return (
                <div data-testid="context-menu">
                    {props!.items.map((item, i) => (
                        <button
                            key={i}
                            data-testid={`context-menu-item-${item.label.toLowerCase().replace(/\s+/g, '-')}`}
                            disabled={item.disabled}
                            onClick={item.onClick}
                        >
                            {item.label}
                        </button>
                    ))}
                </div>
            );
        },
    }),
);

const mockSetContent = vi.fn();
const mockClearContent = vi.fn();
const mockGetHTML = vi.fn(() => '<p>content</p>');
let selectionEmpty = true;

const mockEditor = {
    commands: { setContent: mockSetContent, clearContent: mockClearContent },
    getHTML: mockGetHTML,
    isActive: vi.fn(() => false),
    getAttributes: vi.fn(() => ({})),
    state: {
        get selection() {
            return { empty: selectionEmpty, from: 1, to: 5 };
        },
    },
    chain: () => ({
        setMeta: () => ({ setContent: (...args: any[]) => ({ run: () => mockSetContent(...args) }) }),
        focus: () => ({
            toggleBold: () => ({ run: vi.fn() }),
            toggleItalic: () => ({ run: vi.fn() }),
            toggleStrike: () => ({ run: vi.fn() }),
            toggleHeading: () => ({ run: vi.fn() }),
            toggleBulletList: () => ({ run: vi.fn() }),
            toggleOrderedList: () => ({ run: vi.fn() }),
            toggleTaskList: () => ({ run: vi.fn() }),
            toggleBlockquote: () => ({ run: vi.fn() }),
            toggleCode: () => ({ run: vi.fn() }),
            toggleCodeBlock: () => ({ run: vi.fn() }),
            setLink: () => ({ run: vi.fn() }),
            unsetLink: () => ({ run: vi.fn() }),
            setHorizontalRule: () => ({ run: vi.fn() }),
        }),
    }),
};

vi.mock('@tiptap/react', () => ({
    useEditor: (config: { onUpdate?: (...args: unknown[]) => void }) => {
        return mockEditor;
    },
    EditorContent: ({ editor }: { editor: unknown }) =>
        editor ? <div data-testid="editor-content" /> : null,
}));

vi.mock('@tiptap/starter-kit', () => ({ StarterKit: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-task-list', () => ({ TaskList: {} }));
vi.mock('@tiptap/extension-task-item', () => ({ TaskItem: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-link', () => ({ Link: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-placeholder', () => ({ Placeholder: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-table', () => ({ Table: { configure: () => ({}) } }));
vi.mock('@tiptap/extension-table-row', () => ({ TableRow: {} }));
// tableCellBackground.ts calls `.extend()` on both of these at import time, so
// the stubs need it or the whole module graph fails to load.
// `.extend()` returns the stub itself: the cell/header extensions are subclassed
// twice (tableCellBackground, then tableColumnWrap), so a one-shot stub runs out.
vi.mock('@tiptap/extension-table-cell', () => {
    const stub: any = {};
    stub.extend = () => stub;
    return { TableCell: stub };
});
vi.mock('@tiptap/extension-table-header', () => {
    const stub: any = {};
    stub.extend = () => stub;
    return { TableHeader: stub };
});
vi.mock('@tiptap/extension-highlight', () => ({ Highlight: { configure: () => ({}) } }));
vi.mock('@plusplusoneplusplus/tiptap-react/image', () => ({
    ResizableImage: { configure: () => ({}) },
}));
vi.mock(
    '@plusplusoneplusplus/tiptap-kit/comment-mark',
    () => ({ CommentExtension: { configure: () => ({}) } }),
);

import { NoteEditor } from '../../../src/react/features/notes/editor/NoteEditor';

// ── Tests ───────────────────────────────────────────────────────────────────

describe('NoteEditor — right-click context menu', () => {
    beforeEach(() => {
        mockGetContent.mockResolvedValue({ content: '', path: 'p.md' });
        mockSaveContent.mockReset();
        mockSetContent.mockReset();
        mockClearContent.mockReset();
        selectionEmpty = true;
        contextMenuProps = null;
    });

    afterEach(() => {
        cleanup();
    });

    it('shows context menu on right-click when text is selected', async () => {
        selectionEmpty = false;
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        // Right-click on the editor area
        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        fireEvent.contextMenu(editorWrapper, { clientX: 100, clientY: 200 });

        expect(screen.getByTestId('context-menu')).toBeDefined();
        expect(screen.getByTestId('context-menu-item-add-comment')).toBeDefined();
    });

    it('does not show context menu on right-click without selection', async () => {
        selectionEmpty = true;
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        fireEvent.contextMenu(editorWrapper, { clientX: 100, clientY: 200 });

        expect(screen.queryByTestId('context-menu')).toBeNull();
    });

    it('clicking "Add comment" calls onCommentCreate', async () => {
        selectionEmpty = false;
        const onCommentCreate = vi.fn();
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={onCommentCreate} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        fireEvent.contextMenu(editorWrapper, { clientX: 100, clientY: 200 });

        fireEvent.click(screen.getByTestId('context-menu-item-add-comment'));
        expect(onCommentCreate).toHaveBeenCalledTimes(1);
    });

    it('context menu closes after clicking "Add comment"', async () => {
        selectionEmpty = false;
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        fireEvent.contextMenu(editorWrapper, { clientX: 100, clientY: 200 });
        expect(screen.getByTestId('context-menu')).toBeDefined();

        fireEvent.click(screen.getByTestId('context-menu-item-add-comment'));

        // After clicking, context menu should be closed
        expect(screen.queryByTestId('context-menu')).toBeNull();
    });

    it('context menu receives correct position from right-click coordinates', async () => {
        selectionEmpty = false;
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        fireEvent.contextMenu(editorWrapper, { clientX: 150, clientY: 300 });

        expect(contextMenuProps).not.toBeNull();
        expect(contextMenuProps!.position).toEqual({ x: 150, y: 300 });
    });

    it('context menu onClose callback clears the menu', async () => {
        selectionEmpty = false;
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        fireEvent.contextMenu(editorWrapper, { clientX: 100, clientY: 200 });
        expect(screen.getByTestId('context-menu')).toBeDefined();

        // Simulate closing via onClose callback (e.g., Escape or outside click)
        act(() => {
            contextMenuProps!.onClose();
        });

        expect(screen.queryByTestId('context-menu')).toBeNull();
    });
});

describe('NoteEditor — right-click on a markdown link', () => {
    /** Insert an anchor into the rich-editor container and right-click it. */
    function rightClickLink(href: string): void {
        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        const anchor = document.createElement('a');
        anchor.setAttribute('href', href);
        anchor.textContent = 'link text';
        editorWrapper.appendChild(anchor);
        fireEvent.contextMenu(anchor, { clientX: 120, clientY: 240 });
    }

    let openSpy: ReturnType<typeof vi.spyOn>;
    let writeText: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        mockGetContent.mockResolvedValue({ content: '', path: 'p.md' });
        selectionEmpty = true;
        contextMenuProps = null;
        openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
        writeText = vi.fn(() => Promise.resolve());
        Object.defineProperty(navigator, 'clipboard', {
            value: { writeText },
            configurable: true,
        });
    });

    afterEach(() => {
        cleanup();
        openSpy.mockRestore();
    });

    it('shows Open/Copy link items when right-clicking a link with no selection', async () => {
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        rightClickLink('https://example.com/page');

        expect(screen.getByTestId('context-menu')).toBeDefined();
        expect(screen.getByTestId('context-menu-item-open-link')).toBeDefined();
        expect(screen.getByTestId('context-menu-item-copy-link')).toBeDefined();
        // No selection → the "Add comment" item is not shown.
        expect(screen.queryByTestId('context-menu-item-add-comment')).toBeNull();
    });

    it('clicking "Copy link" copies the raw href to the clipboard', async () => {
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        rightClickLink('./docs/readme.md');
        fireEvent.click(screen.getByTestId('context-menu-item-copy-link'));

        expect(writeText).toHaveBeenCalledWith('./docs/readme.md');
        // Menu closes after the action.
        expect(screen.queryByTestId('context-menu')).toBeNull();
    });

    it('clicking "Open link" opens the href', async () => {
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        rightClickLink('https://example.com/page');
        fireEvent.click(screen.getByTestId('context-menu-item-open-link'));

        expect(openSpy).toHaveBeenCalledWith('https://example.com/page', '_blank', 'noopener');
        expect(screen.queryByTestId('context-menu')).toBeNull();
    });

    it('does not show the menu when right-clicking a non-link with no selection', async () => {
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        const editorWrapper = screen.getByTestId('editor-content').parentElement!;
        fireEvent.contextMenu(editorWrapper, { clientX: 100, clientY: 200 });

        expect(screen.queryByTestId('context-menu')).toBeNull();
    });

    it('shows both link actions and "Add comment" when a link is right-clicked with a selection', async () => {
        selectionEmpty = false;
        await act(async () => {
            render(<NoteEditor workspaceId="ws1" notePath="p.md" onCommentCreate={() => {}} />);
        });
        await waitFor(() => expect(screen.getByTestId('note-editor')).toBeDefined());

        rightClickLink('https://example.com/page');

        expect(screen.getByTestId('context-menu-item-open-link')).toBeDefined();
        expect(screen.getByTestId('context-menu-item-copy-link')).toBeDefined();
        expect(screen.getByTestId('context-menu-item-add-comment')).toBeDefined();
    });
});
