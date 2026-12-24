/**
 * Tests for ToolCallView: timestamp hidden on mobile.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { ToolCallView } from '../../src/react/features/chat/conversation/tool-calls/ToolCallView';
import { mockViewport } from '../helpers/viewport-mock';

let viewportCleanup: (() => void) | undefined;

afterEach(() => {
    viewportCleanup?.();
    viewportCleanup = undefined;
});

function renderCard(overrides: Record<string, unknown> = {}, depth = 0) {
    return render(
        <ToolCallView
            toolCall={{
                id: 'tc-1',
                toolName: 'grep',
                args: { pattern: 'foo', path: '/src' },
                result: '3 matches found',
                status: 'completed',
                startTime: '2026-04-04T12:30:00.000Z',
                endTime: '2026-04-04T12:30:01.200Z',
                ...overrides,
            }}
            depth={depth}
        />
    );
}

describe('ToolCallView — timestamp hidden on mobile', () => {
    it('hides timestamp on mobile viewport', () => {
        viewportCleanup = mockViewport(375);
        renderCard();
        // startTimeLabel is not rendered on mobile
        const d = new Date('2026-04-04T12:30:00.000Z');
        let hh = d.getHours();
        const ampm = hh >= 12 ? 'PM' : 'AM';
        hh = hh % 12 || 12;
        const mm = String(d.getMinutes()).padStart(2, '0');
        expect(screen.queryByText(new RegExp(`${hh}:${mm} ${ampm}`))).toBeNull();
    });

    it('shows timestamp on desktop viewport', () => {
        viewportCleanup = mockViewport(1024);
        renderCard();
        const d = new Date('2026-04-04T12:30:00.000Z');
        let hh = d.getHours();
        const ampm = hh >= 12 ? 'PM' : 'AM';
        hh = hh % 12 || 12;
        const mm = String(d.getMinutes()).padStart(2, '0');
        expect(screen.getByText(new RegExp(`${hh}:${mm} ${ampm}`))).toBeTruthy();
    });
});
