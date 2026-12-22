/**
 * Tests for ToolCallGroupView semantic summaries and the timestamp hidden on mobile.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';
import { ToolCallGroupView } from '../../src/react/features/chat/conversation/tool-calls/ToolCallGroupView';
import { mockViewport } from '../helpers/viewport-mock';

let viewportCleanup: (() => void) | undefined;

afterEach(() => {
    viewportCleanup?.();
    viewportCleanup = undefined;
});

const baseToolCalls = [
    {
        id: 'tc-1',
        toolName: 'view',
        args: { path: '/src/a.ts' },
        result: 'file content',
        status: 'completed',
        startTime: '2026-04-04T12:30:00.000Z',
        endTime: '2026-04-04T12:30:01.200Z',
    },
    {
        id: 'tc-2',
        toolName: 'view',
        args: { path: '/src/b.ts' },
        result: 'file content',
        status: 'completed',
        startTime: '2026-04-04T12:30:01.500Z',
        endTime: '2026-04-04T12:30:02.000Z',
    },
];

function renderGroup(overrides: Record<string, unknown> = {}) {
    return render(
        <ToolCallGroupView
            category="read"
            toolCalls={baseToolCalls}
            compactness={1}
            renderToolTree={(id) => <div data-testid={`tool-${id}`}>{id}</div>}
            {...overrides}
        />
    );
}

describe('ToolCallGroupView — semantic shell group summary', () => {
    const shellCalls = [
        { id: 'sh-1', toolName: 'shell', args: { command: 'rg foo' }, status: 'completed' },
        { id: 'sh-2', toolName: 'shell', args: { command: 'grep bar src' }, status: 'completed' },
    ];

    it('uses a homogeneous semantic label for an all-search shell group', () => {
        render(
            <ToolCallGroupView
                category="shell"
                toolCalls={shellCalls}
                compactness={1}
                renderToolTree={(id) => <div data-testid={`tool-${id}`}>{id}</div>}
            />
        );
        expect(document.querySelector('.tool-call-group-label')?.textContent).toContain('2 searches');
    });

    it('falls back to the generic summary for a mixed shell group', () => {
        render(
            <ToolCallGroupView
                category="shell"
                toolCalls={[
                    { id: 'm-1', toolName: 'shell', args: { command: 'rg foo' }, status: 'completed' },
                    { id: 'm-2', toolName: 'shell', args: { command: 'npm test' }, status: 'completed' },
                ]}
                compactness={1}
                renderToolTree={(id) => <div data-testid={`tool-${id}`}>{id}</div>}
            />
        );
        const label = document.querySelector('.tool-call-group-label')?.textContent ?? '';
        expect(label).toContain('shell operations');
    });
});

describe('ToolCallGroupView — timestamp hidden on mobile', () => {
    it('hides timestamp on mobile viewport', () => {
        viewportCleanup = mockViewport(375);
        renderGroup();
        // On mobile, the start-time label is not rendered at all
        const d = new Date('2026-04-04T12:30:00.000Z');
        let hh = d.getHours();
        const ampm = hh >= 12 ? 'PM' : 'AM';
        hh = hh % 12 || 12;
        const mm = String(d.getMinutes()).padStart(2, '0');
        expect(screen.queryByText(new RegExp(`${hh}:${mm} ${ampm}`))).toBeNull();
    });

    it('shows timestamp on desktop viewport', () => {
        viewportCleanup = mockViewport(1024);
        renderGroup();
        const d = new Date('2026-04-04T12:30:00.000Z');
        let hh = d.getHours();
        const ampm = hh >= 12 ? 'PM' : 'AM';
        hh = hh % 12 || 12;
        const mm = String(d.getMinutes()).padStart(2, '0');
        expect(screen.getByText(new RegExp(`${hh}:${mm} ${ampm}`))).toBeTruthy();
    });
});
