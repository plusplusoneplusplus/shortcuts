/**
 * Chat header ⋯ menu: Archive / Unarchive and Delete rows. They sit in a last
 * "cleanup" group at every tier, follow the host's handlers, and show disabled
 * with a hint while the chat is running or queued.
 */

import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
import { buildOverflowItems } from '../../../src/react/features/chat/ChatHeader';
import { ChatHeaderOverflowMenu } from '../../../src/react/features/chat/ChatHeaderOverflowMenu';

type BuildProps = Parameters<typeof buildOverflowItems>[1];

function props(overrides: Partial<BuildProps> = {}): BuildProps {
    return {
        task: { duration: 5000 },
        loading: false,
        turns: [{ role: 'user', content: 'hi', timeline: [] } as any],
        isPending: false,
        variant: 'inline',
        isPopOut: false,
        isMobile: false,
        isFloatingChat: false,
        taskId: 't1',
        onFloat: vi.fn(),
        onPopOut: vi.fn(),
        onCopyHtml: vi.fn(),
        copiedHtml: false,
        onExportPdf: vi.fn(),
        onTogglePin: vi.fn(),
        onToggleArchive: vi.fn(),
        onDelete: vi.fn(),
        ...overrides,
    };
}

describe('buildOverflowItems — cleanup rows', () => {
    it.each(['wide', 'medium', 'narrow'] as const)('puts Archive then Delete last at %s tier', tier => {
        const actions = buildOverflowItems(tier, props()).filter(i => !i.info);
        expect(actions.slice(-2).map(i => i.key)).toEqual(['archive-conversation', 'delete-conversation']);
        expect(actions.slice(-2).every(i => i.group === 'cleanup')).toBe(true);
    });

    it('labels Archive / Unarchive from the archive state', () => {
        expect(buildOverflowItems('wide', props()).find(i => i.key === 'archive-conversation')?.label).toBe('Archive');
        expect(buildOverflowItems('wide', props({ isArchived: true })).find(i => i.key === 'archive-conversation')?.label).toBe('Unarchive');
    });

    it('marks Delete as destructive and asks for confirmation in its label', () => {
        const del = buildOverflowItems('wide', props()).find(i => i.key === 'delete-conversation');
        expect(del?.label).toBe('Delete…');
        expect(del?.danger).toBe(true);
    });

    it('omits rows whose handler the host does not give', () => {
        const keys = buildOverflowItems('wide', props({ onToggleArchive: undefined, onDelete: undefined })).map(i => i.key);
        expect(keys).not.toContain('archive-conversation');
        expect(keys).not.toContain('delete-conversation');
        const archiveOnly = buildOverflowItems('wide', props({ onDelete: undefined })).map(i => i.key);
        expect(archiveOnly).toContain('archive-conversation');
        expect(archiveOnly).not.toContain('delete-conversation');
    });

    it('disables both rows with a hint while the chat is running or queued', () => {
        const items = buildOverflowItems('wide', props({ cleanupBlocked: true }));
        for (const key of ['archive-conversation', 'delete-conversation']) {
            const item = items.find(i => i.key === key)!;
            expect(item.disabled).toBe(true);
            expect(item.title).toBe('Stop the chat first');
        }
    });

    it('disables Archive while its request is in flight', () => {
        const items = buildOverflowItems('wide', props({ archivePending: true }));
        expect(items.find(i => i.key === 'archive-conversation')?.disabled).toBe(true);
        expect(items.find(i => i.key === 'delete-conversation')?.disabled).toBeFalsy();
    });
});

describe('cleanup rows in the rendered menu', () => {
    function openMenu(overrides: Partial<BuildProps> = {}) {
        const p = props(overrides);
        render(<ChatHeaderOverflowMenu items={buildOverflowItems('wide', p)} />);
        fireEvent.click(screen.getByTestId('chat-header-overflow-btn'));
        return p;
    }

    it('runs Archive directly from the menu', () => {
        const p = openMenu();
        fireEvent.click(screen.getByTestId('overflow-item-archive-conversation'));
        expect(p.onToggleArchive).toHaveBeenCalledTimes(1);
    });

    it('opens the delete confirmation instead of deleting', () => {
        const p = openMenu();
        fireEvent.click(screen.getByTestId('overflow-item-delete-conversation'));
        expect(p.onDelete).toHaveBeenCalledTimes(1);
    });

    it('blocks both rows for an active chat', () => {
        const p = openMenu({ cleanupBlocked: true });
        const archive = screen.getByTestId('overflow-item-archive-conversation');
        const del = screen.getByTestId('overflow-item-delete-conversation');
        expect(archive).toBeDisabled();
        expect(del).toBeDisabled();
        expect(del).toHaveAttribute('title', 'Stop the chat first');
        fireEvent.click(del);
        expect(p.onDelete).not.toHaveBeenCalled();
    });
});
