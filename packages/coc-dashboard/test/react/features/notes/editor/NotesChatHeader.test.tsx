// @vitest-environment jsdom
/**
 * Tests for NotesChatHeader — the single compact Notes Chat header.
 *
 * Covers header composition (identity + context label + scope control),
 * scope switching, the no-selected-note context label fallback, active-chat
 * behavior (New chat routed to the overflow menu), and window action routing
 * for the three presentation modes (lens, side-panel, embedded).
 */
import { describe, it, expect, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { NotesChatHeader, NotesChatScopeToggle } from '../../../../../src/react/features/notes/editor/NotesChatHeader';

describe('NotesChatHeader', () => {
    function renderHeader(overrides: Partial<ComponentProps<typeof NotesChatHeader>> = {}) {
        const props: ComponentProps<typeof NotesChatHeader> = {
            contextLabel: 'My Note',
            scope: 'per-note',
            onScopeChange: vi.fn(),
            windowMode: 'embedded',
            onClose: vi.fn(),
            ...overrides,
        };
        const utils = render(<NotesChatHeader {...props} />);
        return { ...utils, props };
    }

    it('shares compact bot identification when the built-in conversation header is hidden', () => {
        renderHeader({ chatMetadata: {
            metadataProcess: { id: 'queue_chat', botControl: { state: 'active', source: 'teams', controllerLabel: 'Teams bridge' } },
            turnsCount: 0, isPending: true,
        } });
        expect(screen.getByRole('img', { name: 'Bot-managed \u00b7 Teams' }).querySelector('.sr-only')).toBeTruthy();
        expect(screen.getByRole('button', { name: /conversation metadata/i })).toBeTruthy();
    });

    describe('header composition', () => {
        it('calls onClose when the close button is clicked', () => {
            const onClose = vi.fn();
            renderHeader({ onClose });
            fireEvent.click(screen.getByTestId('note-chat-close-btn'));
            expect(onClose).toHaveBeenCalledTimes(1);
        });
    });

    describe('no-selected-note behavior', () => {
        it('renders whatever fallback context label the host supplies (e.g. "No note selected")', () => {
            renderHeader({ contextLabel: 'No note selected' });
            expect(screen.getByTestId('notes-chat-header-context')).toHaveTextContent('No note selected');
        });

        it('still allows switching to workspace scope and closing when no note is selected', () => {
            const onScopeChange = vi.fn();
            const onClose = vi.fn();
            renderHeader({ contextLabel: 'No note selected', onScopeChange, onClose });
            fireEvent.click(screen.getByTestId('chat-scope-per-workspace'));
            expect(onScopeChange).toHaveBeenCalledWith('per-workspace');
            fireEvent.click(screen.getByTestId('note-chat-close-btn'));
            expect(onClose).toHaveBeenCalledTimes(1);
        });
    });

    describe('scope switching', () => {
        it('calls onScopeChange with per-note when the This note button is clicked', () => {
            const onScopeChange = vi.fn();
            renderHeader({ scope: 'per-workspace', onScopeChange });
            fireEvent.click(screen.getByTestId('chat-scope-per-note'));
            expect(onScopeChange).toHaveBeenCalledWith('per-note');
        });

        it('calls onScopeChange with per-workspace when the Workspace button is clicked', () => {
            const onScopeChange = vi.fn();
            renderHeader({ scope: 'per-note', onScopeChange });
            fireEvent.click(screen.getByTestId('chat-scope-per-workspace'));
            expect(onScopeChange).toHaveBeenCalledWith('per-workspace');
        });

        it('marks the active scope option with aria-pressed', () => {
            renderHeader({ scope: 'per-note' });
            expect(screen.getByTestId('chat-scope-per-note').getAttribute('aria-pressed')).toBe('true');
            expect(screen.getByTestId('chat-scope-per-workspace').getAttribute('aria-pressed')).toBe('false');
        });

        it('does not discard conversation state itself — it only forwards the requested scope', () => {
            // NotesChatHeader is a pure presentation control; persistence of each
            // scope's conversation/draft/binding is owned by useNotesChat and
            // exercised in useNotesChat.test.ts. Here we only assert the toggle
            // reports intent without any side channel.
            const onScopeChange = vi.fn();
            renderHeader({ scope: 'per-note', onScopeChange });
            fireEvent.click(screen.getByTestId('chat-scope-per-workspace'));
            expect(onScopeChange).toHaveBeenCalledTimes(1);
        });
    });

    describe('active-chat behavior — New chat via overflow', () => {
        it('does not render an overflow menu when onNewChat is not provided (no active chat)', () => {
            renderHeader({ onNewChat: undefined });
            expect(screen.queryByTestId('chat-header-overflow-btn')).toBeNull();
        });

        it('calls onNewChat when the overflow New chat item is clicked', () => {
            const onNewChat = vi.fn();
            renderHeader({ onNewChat });
            fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
            fireEvent.click(screen.getByTestId('overflow-item-new-chat'));
            expect(onNewChat).toHaveBeenCalledTimes(1);
        });
    });

    describe('path-reference affordance (📎)', () => {
        it('is hidden when no chatNotePath is provided (no bound chat note)', () => {
            renderHeader();
            expect(screen.queryByTestId('notes-chat-path-ref')).toBeNull();
        });

        it('is hidden in the per-workspace scope shape (chatNotePath null)', () => {
            renderHeader({ scope: 'per-workspace', chatNotePath: null });
            expect(screen.queryByTestId('notes-chat-path-ref')).toBeNull();
        });

        it('renders the 📎 button with the full path in its tooltip when chatNotePath is set', () => {
            renderHeader({ chatNotePath: 'Plans/roadmap.md', chatNoteTitle: 'roadmap' });
            const btn = screen.getByTestId('notes-chat-path-ref');
            expect(btn).toBeTruthy();
            expect(btn.getAttribute('title')).toBe('Path reference: Plans/roadmap.md');
            expect(btn.getAttribute('aria-label')).toBe('Path reference: Plans/roadmap.md');
        });

        it('tints blue and is not marked switched in the normal (non-switched) case', () => {
            renderHeader({ chatNotePath: 'Plans/roadmap.md', chatNoteTitle: 'roadmap', isSwitched: false });
            const btn = screen.getByTestId('notes-chat-path-ref');
            expect(btn.className).toContain('text-[#5b4bdb]');
            expect(btn.getAttribute('data-switched')).toBe('false');
        });

        it('tints amber and swaps to the "Attached to…" warning tooltip when switched', () => {
            renderHeader({ chatNotePath: 'Plans/roadmap.md', chatNoteTitle: 'roadmap', isSwitched: true });
            const btn = screen.getByTestId('notes-chat-path-ref');
            expect(btn.className).toContain('text-[#9a6700]');
            expect(btn.getAttribute('data-switched')).toBe('true');
            expect(btn.getAttribute('title')).toBe('Attached to roadmap — Start New Chat to switch.');
            expect(btn.getAttribute('aria-label')).toBe('Attached to roadmap — Start New Chat to switch.');
        });

        it('falls back to the file name when chatNoteTitle is missing in the switched tooltip', () => {
            renderHeader({ chatNotePath: 'Plans/roadmap.md', chatNoteTitle: null, isSwitched: true });
            const btn = screen.getByTestId('notes-chat-path-ref');
            expect(btn.getAttribute('title')).toBe('Attached to roadmap — Start New Chat to switch.');
        });
    });

    describe('conversation metadata ("i")', () => {
        const META = {
            metadataProcess: { id: 'proc-1', status: 'completed', metadata: { model: 'gpt-4' } },
            turnsCount: 2,
            isPending: false,
        };

        it('renders no metadata button without a bundle', () => {
            renderHeader();
            expect(screen.queryByRole('button', { name: /conversation metadata/i })).toBeNull();
        });

        it('renders the metadata button when a bundle is supplied', () => {
            renderHeader({ chatMetadata: META });
            expect(screen.getByRole('button', { name: /conversation metadata/i })).toBeTruthy();
        });

        it('renders nothing for a pending chat — the shared button owns that gate', () => {
            renderHeader({ chatMetadata: { ...META, isPending: true } });
            expect(screen.queryByRole('button', { name: /conversation metadata/i })).toBeNull();
        });
    });

    describe('window action routing', () => {
        it('lens mode shows minimize and pin, hides unpin', () => {
            renderHeader({ windowMode: 'lens', onMinimize: vi.fn(), onPin: vi.fn(), onUnpin: vi.fn() });
            expect(screen.getByTestId('notes-chat-minimize-btn')).toBeTruthy();
            expect(screen.getByTestId('notes-chat-pin-btn')).toBeTruthy();
            expect(screen.queryByTestId('notes-chat-unpin-btn')).toBeNull();
        });

        it('lens mode calls onMinimize and onPin on click', () => {
            const onMinimize = vi.fn();
            const onPin = vi.fn();
            renderHeader({ windowMode: 'lens', onMinimize, onPin });
            fireEvent.click(screen.getByTestId('notes-chat-minimize-btn'));
            fireEvent.click(screen.getByTestId('notes-chat-pin-btn'));
            expect(onMinimize).toHaveBeenCalledTimes(1);
            expect(onPin).toHaveBeenCalledTimes(1);
        });

        it('side-panel mode shows unpin, hides minimize and pin', () => {
            renderHeader({ windowMode: 'side-panel', onMinimize: vi.fn(), onPin: vi.fn(), onUnpin: vi.fn() });
            expect(screen.getByTestId('notes-chat-unpin-btn')).toBeTruthy();
            expect(screen.queryByTestId('notes-chat-minimize-btn')).toBeNull();
            expect(screen.queryByTestId('notes-chat-pin-btn')).toBeNull();
        });

        it('side-panel mode calls onUnpin on click', () => {
            const onUnpin = vi.fn();
            renderHeader({ windowMode: 'side-panel', onUnpin });
            fireEvent.click(screen.getByTestId('notes-chat-unpin-btn'));
            expect(onUnpin).toHaveBeenCalledTimes(1);
        });

        it('embedded mode hides minimize, pin, and unpin — only close (and overflow when available) remain', () => {
            renderHeader({ windowMode: 'embedded', onMinimize: vi.fn(), onPin: vi.fn(), onUnpin: vi.fn() });
            expect(screen.queryByTestId('notes-chat-minimize-btn')).toBeNull();
            expect(screen.queryByTestId('notes-chat-pin-btn')).toBeNull();
            expect(screen.queryByTestId('notes-chat-unpin-btn')).toBeNull();
            expect(screen.getByTestId('note-chat-close-btn')).toBeTruthy();
        });

        it('omits action buttons entirely when their handler is not supplied, even in the matching window mode', () => {
            renderHeader({ windowMode: 'lens' /* onMinimize/onPin omitted */ });
            expect(screen.queryByTestId('notes-chat-minimize-btn')).toBeNull();
            expect(screen.queryByTestId('notes-chat-pin-btn')).toBeNull();
        });
    });
});

describe('NotesChatScopeToggle', () => {
    it('renders This note, Section, and Workspace options', () => {
        render(<NotesChatScopeToggle scope="per-note" onScopeChange={vi.fn()} sectionAvailable />);
        expect(screen.getByTestId('chat-scope-per-note')).toHaveTextContent('This note');
        expect(screen.getByTestId('chat-scope-per-section')).toHaveTextContent('Section');
        expect(screen.getByTestId('chat-scope-per-workspace')).toHaveTextContent('Workspace');
    });

    it('reports per-section when the middle segment is clicked', () => {
        const onScopeChange = vi.fn();
        render(<NotesChatScopeToggle scope="per-note" onScopeChange={onScopeChange} sectionAvailable />);
        fireEvent.click(screen.getByTestId('chat-scope-per-section'));
        expect(onScopeChange).toHaveBeenCalledWith('per-section');
    });

    describe('a note with no parent folder', () => {
        it('disables Section rather than letting it select and resolve to nothing', () => {
            const onScopeChange = vi.fn();
            render(<NotesChatScopeToggle scope="per-note" onScopeChange={onScopeChange} />);
            const section = screen.getByTestId('chat-scope-per-section');
            expect(section).toBeDisabled();
            expect(section.getAttribute('title')).toBe("This note isn't in a folder");
            fireEvent.click(section);
            expect(onScopeChange).not.toHaveBeenCalled();
        });

        it('leaves the other two segments usable', () => {
            const onScopeChange = vi.fn();
            render(<NotesChatScopeToggle scope="per-note" onScopeChange={onScopeChange} />);
            fireEvent.click(screen.getByTestId('chat-scope-per-workspace'));
            expect(onScopeChange).toHaveBeenCalledWith('per-workspace');
        });
    });

    it('explains section scope in the enabled tooltip', () => {
        render(<NotesChatScopeToggle scope="per-note" onScopeChange={vi.fn()} sectionAvailable />);
        expect(screen.getByTestId('chat-scope-per-section').getAttribute('title'))
            .toBe('One chat for every note in this folder');
    });
});
