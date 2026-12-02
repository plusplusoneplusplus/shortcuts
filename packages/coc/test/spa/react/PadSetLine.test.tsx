/**
 * Tests for the compact Chat Pad `pad_set` tool-call line (AC-08).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { ConversationTurnBubble } from '../../../src/server/spa/client/react/features/chat/conversation/ConversationTurnBubble';
import { getPadSetLineText, isPadSetToolName } from '../../../src/server/spa/client/react/features/chat/conversation/tool-calls/PadSetLine';
import type { ClientConversationTurn } from '../../../src/server/spa/client/react/types/dashboard';

vi.mock('../../../src/server/spa/client/react/hooks/preferences/useDisplaySettings', () => ({
    useDisplaySettings: () => ({ showReportIntent: false }),
}));

vi.mock('../../../src/server/spa/client/react/shared/MarkdownView', () => ({
    MarkdownView: ({ html }: { html: string }) => <div data-testid="markdown-view" dangerouslySetInnerHTML={{ __html: html }} />,
}));

vi.mock('../../../src/server/spa/client/diff/markdown-renderer', () => ({
    renderMarkdownToHtml: (s: string) => `<p>${s}</p>`,
}));

afterEach(() => cleanup());

function padCall(id: string, key: string, value: string, extra: Record<string, unknown> = {}) {
    const result = value === ''
        ? JSON.stringify({ success: true, action: 'deleted', message: `Removed from pad: ${key}` })
        : JSON.stringify({ success: true, action: 'added', message: `Saved to pad: ${key}` });
    return [
        { type: 'tool-start', timestamp: `${id}-s`, toolCall: { id, toolName: 'pad_set', args: { key, value }, status: 'running' } },
        { type: 'tool-complete', timestamp: `${id}-c`, toolCall: { id, toolName: 'pad_set', args: { key, value }, status: 'completed', result, ...extra } },
    ];
}

function assistantTurn(timeline: unknown[]): ClientConversationTurn {
    return { role: 'assistant', content: '', timestamp: '2026-12-02T00:00:00Z', streaming: false, timeline: timeline as any };
}

describe('PadSetLine helpers', () => {
    it('recognizes plain and MCP-qualified pad_set names', () => {
        expect(isPadSetToolName('pad_set')).toBe(true);
        expect(isPadSetToolName('mcp__coc_llm_tools__pad_set')).toBe(true);
        expect(isPadSetToolName('pad_get')).toBe(false);
        expect(isPadSetToolName('write_canvas')).toBe(false);
    });

    it('labels a single save, delete, failure and running call', () => {
        const base = { id: 'a', toolName: 'pad_set' };
        expect(getPadSetLineText([{ ...base, args: { key: 'Request ID', value: 'r-1' }, status: 'completed', result: '{"success":true,"action":"added"}' }]).text)
            .toBe('📌 Saved to pad: Request ID');
        expect(getPadSetLineText([{ ...base, args: '{"key":"Region","value":""}', status: 'completed', result: '{"success":true,"action":"deleted"}' }]).text)
            .toBe('📌 Removed from pad: Region');
        const failed = getPadSetLineText([{ ...base, args: { key: 'Big', value: 'x' }, status: 'completed', result: '{"success":false,"error":"Value is too long"}' }]);
        expect(failed.text).toBe('📌 Pad update failed: Big');
        expect(failed.title).toBe('Value is too long');
        expect(getPadSetLineText([{ ...base, args: { key: 'Time', value: 'now' }, status: 'running' }]).text)
            .toBe('📌 Saving to pad: Time…');
    });

    it('groups several calls into one line and lists keys in the tooltip', () => {
        const tools = ['Account', 'Request ID', 'Region'].map((key, i) => ({
            id: `p${i}`, toolName: 'pad_set', args: { key, value: 'v' }, status: 'completed', result: '{"success":true,"action":"added"}',
        }));
        expect(getPadSetLineText(tools)).toEqual({ text: '📌 Saved 3 items to pad', title: 'Account, Request ID, Region' });
        tools[1].result = '{"success":false,"error":"bad"}';
        expect(getPadSetLineText(tools).text).toBe('📌 Saved 3 items to pad (1 failed)');
    });
});

describe('ConversationTurnBubble — pad_set rendering', () => {
    it('renders one pad_set call as a compact line instead of a tool card', () => {
        const { container, getAllByTestId } = render(
            <ConversationTurnBubble turn={assistantTurn([
                { type: 'content', timestamp: 't0', content: 'Found the request.' },
                ...padCall('p1', 'Request ID', 'abc-123'),
            ])} />,
        );
        const lines = getAllByTestId('pad-set-line');
        expect(lines).toHaveLength(1);
        expect(lines[0].textContent).toBe('📌 Saved to pad: Request ID');
        expect(container.querySelector('.tool-call-card, .tool-call-header')).toBeNull();
    });

    it('groups consecutive pad_set calls in a turn into one line', () => {
        const { getAllByTestId } = render(
            <ConversationTurnBubble turn={assistantTurn([
                ...padCall('p1', 'Account', 'contoso'),
                ...padCall('p2', 'Request ID', 'abc-123'),
                ...padCall('p3', 'Region', 'westus2'),
                { type: 'content', timestamp: 't9', content: 'Saved the details.' },
            ])} />,
        );
        const lines = getAllByTestId('pad-set-line');
        expect(lines).toHaveLength(1);
        expect(lines[0].textContent).toBe('📌 Saved 3 items to pad');
        expect(lines[0].getAttribute('title')).toBe('Account, Request ID, Region');
    });

    it('keeps separate lines when text sits between pad_set calls', () => {
        const { getAllByTestId } = render(
            <ConversationTurnBubble turn={assistantTurn([
                ...padCall('p1', 'Account', 'contoso'),
                { type: 'content', timestamp: 't5', content: 'Now the region.' },
                ...padCall('p2', 'Region', ''),
            ])} />,
        );
        const lines = getAllByTestId('pad-set-line').map(el => el.textContent);
        expect(lines).toEqual(['📌 Saved to pad: Account', '📌 Removed from pad: Region']);
    });
});
