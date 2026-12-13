// @vitest-environment jsdom
/**
 * Tests for ChatMetadataButton — the shared conversation "i" button.
 *
 * Covers the gates it owns on behalf of every chat header: nothing rendered
 * while the chat is pending or before a merged process exists.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { ChatMetadataButton, type ChatHeaderMetadata } from '../../../../src/react/features/chat/conversation/ChatMetadataButton';

const { mockBreakpoint, popoverProps } = vi.hoisted(() => ({
    mockBreakpoint: { isMobile: false, isTablet: false, isDesktop: true },
    popoverProps: [] as any[],
}));

vi.mock('../../../../src/react/hooks/ui/useBreakpoint', () => ({
    useBreakpoint: () => mockBreakpoint,
}));

vi.mock('../../../../src/react/features/chat/conversation/ConversationMetadataPopover', () => ({
    ConversationMetadataPopover: (props: any) => {
        popoverProps.push(props);
        return React.createElement('button', { 'data-testid': 'metadata-popover' }, 'i');
    },
}));

const BASE: ChatHeaderMetadata = {
    metadataProcess: { id: 'proc-1', metadata: { model: 'gpt-4' } },
    turnsCount: 3,
    isPending: false,
    forking: false,
};

function renderButton(overrides: Partial<React.ComponentProps<typeof ChatMetadataButton>> = {}) {
    return render(<ChatMetadataButton {...BASE} {...overrides} />);
}

beforeEach(() => {
    popoverProps.length = 0;
    mockBreakpoint.isMobile = false;
});

describe('ChatMetadataButton', () => {
    it('allows safe bot provenance inspection while an initial chat is queued', () => {
        const botControl = { state: 'active', source: 'teams', controllerLabel: 'Teams bridge' };
        renderButton({ isPending: true, metadataProcess: { id: 'queue_task', botControl } });
        expect(screen.getByTestId('metadata-popover')).toBeTruthy();
        expect(popoverProps[0].process.botControl).toEqual(botControl);
    });

    it('renders the popover with the metadata bundle', () => {
        renderButton();
        expect(screen.getByTestId('metadata-popover')).toBeTruthy();
        expect(popoverProps[0].process).toBe(BASE.metadataProcess);
        expect(popoverProps[0].turnsCount).toBe(3);
    });

    it('renders nothing while the chat is pending', () => {
        const { container } = renderButton({ isPending: true });
        expect(container.innerHTML).toBe('');
    });

    it('renders nothing without a merged process', () => {
        const { container } = renderButton({ metadataProcess: null });
        expect(container.innerHTML).toBe('');
    });

    it('forwards fork, fresh-context and extra rows untouched on both tiers', () => {
        const onFork = vi.fn();
        const onStartFreshSameContext = vi.fn();
        const extraRows = [{ label: 'Repository', value: 'coc' }];
        mockBreakpoint.isMobile = true;
        renderButton({ onFork, forking: true, onStartFreshSameContext, startingFreshSameContext: true, extraRows });
        expect(popoverProps[0].onFork).toBe(onFork);
        expect(popoverProps[0].forking).toBe(true);
        expect(popoverProps[0].onStartFreshSameContext).toBe(onStartFreshSameContext);
        expect(popoverProps[0].startingFreshSameContext).toBe(true);
        expect(popoverProps[0].extraRows).toBe(extraRows);
    });

    it.each([false, true])('preserves the exact inventory target on mobile=%s', mobile => {
        mockBreakpoint.isMobile = mobile;
        const toolInventoryTarget = { client: { processes: {} } as any, workspaceId: 'raw-owner', processId: 'owned-process', refreshKey: 'latest-turn' };
        renderButton({ toolInventoryTarget });
        expect(popoverProps[0].toolInventoryTarget).toBe(toolInventoryTarget);
    });

    it('passes a custom trigger class through to the popover', () => {
        renderButton({ triggerClassName: 'h-6 w-6' });
        expect(popoverProps[0].triggerClassName).toBe('h-6 w-6');
    });
});
