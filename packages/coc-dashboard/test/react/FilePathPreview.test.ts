/**
 * Regression tests for file path hover preview in React SPA.
 *
 * Ensures `.file-path-link` spans rendered from markdown still trigger
 * delegated hover previews after the React migration.
 */
/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

function mockWorkspaceAndPreview(fetchMock: ReturnType<typeof vi.fn>, overrides?: {
    fileName?: string;
    lines?: string[];
    totalLines?: number;
    truncated?: boolean;
}) {
    fetchMock
        .mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                workspaces: [{ id: 'ws-1', rootPath: '/Users/test/Documents/Projects/shortcuts' }],
            }),
        })
        .mockResolvedValueOnce({
            ok: true,
            json: async () => ({
                path: '/Users/test/Documents/Projects/shortcuts/src/app.ts',
                fileName: overrides?.fileName ?? 'app.ts',
                lines: overrides?.lines ?? ['const value = 1;'],
                totalLines: overrides?.totalLines ?? 1,
                truncated: overrides?.truncated ?? false,
            }),
        });
}

async function hoverAndWait(link: HTMLElement) {
    link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    await Promise.resolve();
    await Promise.resolve();
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
    return {
        x: left,
        y: top,
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
        toJSON: () => ({}),
    } as DOMRect;
}

describe('file-path-preview delegation', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('shows tooltip and fetches preview data on hover', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">shortcuts/src/app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');

        const link = document.querySelector('.file-path-link') as HTMLElement;
        await hoverAndWait(link);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement | null;
        expect(tooltip).not.toBeNull();
        expect(tooltip?.textContent || '').toContain('app.ts');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0]?.[0]).toContain('/api/workspaces');
        expect(fetchMock.mock.calls[1]?.[0]).toContain('/api/workspaces/ws-1/files/preview');
    });

    it('renders row-based lines instead of legacy pre+join', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock, {
            lines: ['const a = 1;', 'const b = 2;', 'const c = 3;'],
            totalLines: 3,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

        const rows = document.querySelectorAll('.file-preview-line');
        expect(rows.length).toBe(3);

        expect(document.querySelector('pre.file-preview-code')).toBeNull();
        expect(document.querySelector('.file-preview-lines')).not.toBeNull();
    });

    it('renders line numbers aligned with each row', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock, {
            lines: ['line one', 'line two', 'line three'],
            totalLines: 3,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

        const lineNumbers = document.querySelectorAll('.file-preview-line-number');
        expect(lineNumbers.length).toBe(3);
        expect(lineNumbers[0].textContent).toBe('1');
        expect(lineNumbers[1].textContent).toBe('2');
        expect(lineNumbers[2].textContent).toBe('3');

        // Each number is a sibling of line content in the same row
        for (const num of lineNumbers) {
            const row = num.parentElement;
            expect(row?.classList.contains('file-preview-line')).toBe(true);
            expect(row?.querySelector('.file-preview-line-content')).not.toBeNull();
        }
    });

    it('line content supports word wrap via CSS classes', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock, {
            lines: ['a very long line that should eventually wrap in the tooltip container'],
            totalLines: 1,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

        const content = document.querySelector('.file-preview-line-content') as HTMLElement;
        expect(content).not.toBeNull();
        expect(content.className).toBe('file-preview-line-content');
    });

    it('handles empty lines without collapsing rows', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock, {
            lines: ['first', '', 'third'],
            totalLines: 3,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

        const rows = document.querySelectorAll('.file-preview-line');
        expect(rows.length).toBe(3);

        // Empty line should contain zero-width space to prevent row collapse
        const emptyContent = rows[1].querySelector('.file-preview-line-content');
        expect(emptyContent?.textContent).toBe('\u200B');
    });

    it('shows truncation info when file is truncated', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock, {
            lines: ['line 1'],
            totalLines: 250,
            truncated: true,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.textContent).toContain('250 total');
    });

    it('does not show tooltip for file-path-link with data-no-preview-hover', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}" data-no-preview-hover>shortcuts/src/app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');

        const link = document.querySelector('.file-path-link') as HTMLElement;
        await hoverAndWait(link);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement | null;
        // Tooltip element may exist but should not be visible
        if (tooltip) {
            expect(tooltip.style.display).toBe('none');
        }
        // No fetch calls should have been made for the preview
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('click still works on file-path-link with data-no-preview-hover', async () => {
        const fullPath = '/data/repos/abc/tasks/sample.md';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}" data-no-preview-hover>sample.md</span>
            </div>
        `;

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);

        await import('../../src/react/shared/file-path/file-path-preview');

        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');

        const link = document.querySelector('.file-path-link') as HTMLElement;
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: { filePath: fullPath },
            })
        );
    });

    it('dispatches markdown review open event on click', async () => {
        const fullPath = '/data/repos/abc/tasks/sample.md';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">sample.md</span>
            </div>
        `;

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);

        await import('../../src/react/shared/file-path/file-path-preview');

        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');

        const link = document.querySelector('.file-path-link') as HTMLElement;
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: { filePath: fullPath },
            })
        );
    });

    it('does not register hover listeners on mobile (pointer: coarse)', async () => {
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="/Users/test/src/app.ts">app.ts</span>
            </div>
        `;

        const originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn().mockImplementation((query: string) => ({
            matches: query === '(pointer: coarse)',
            media: query,
            onchange: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));

        // Spy before import so we capture all registrations
        const addSpy = vi.spyOn(document.body, 'addEventListener');

        try {
            await import('../../src/react/shared/file-path/file-path-preview');

            const mouseoverCalls = addSpy.mock.calls.filter(([evt]) => evt === 'mouseover');
            const mouseoutCalls = addSpy.mock.calls.filter(([evt]) => evt === 'mouseout');
            expect(mouseoverCalls.length).toBe(0);
            expect(mouseoutCalls.length).toBe(0);
        } finally {
            window.matchMedia = originalMatchMedia;
        }
    });

    it('does not register hover listeners when UA matches mobile pattern', async () => {
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="/Users/test/src/app.ts">app.ts</span>
            </div>
        `;

        const originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn().mockImplementation((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));

        const originalUA = navigator.userAgent;
        Object.defineProperty(navigator, 'userAgent', {
            value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)',
            configurable: true,
        });

        const addSpy = vi.spyOn(document.body, 'addEventListener');

        try {
            await import('../../src/react/shared/file-path/file-path-preview');

            const mouseoverCalls = addSpy.mock.calls.filter(([evt]) => evt === 'mouseover');
            const mouseoutCalls = addSpy.mock.calls.filter(([evt]) => evt === 'mouseout');
            expect(mouseoverCalls.length).toBe(0);
            expect(mouseoutCalls.length).toBe(0);
        } finally {
            window.matchMedia = originalMatchMedia;
            Object.defineProperty(navigator, 'userAgent', { value: originalUA, configurable: true });
        }
    });

    it('click still works on mobile (hover suppressed but click preserved)', async () => {
        const fullPath = '/data/repos/abc/tasks/sample.md';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">sample.md</span>
            </div>
        `;

        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);

        const originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn().mockImplementation((query: string) => ({
            matches: query === '(pointer: coarse)',
            media: query,
            onchange: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));

        try {
            await import('../../src/react/shared/file-path/file-path-preview');

            const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
            const link = document.querySelector('.file-path-link') as HTMLElement;
            link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

            expect(dispatchSpy).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'coc-open-markdown-review' })
            );
        } finally {
            window.matchMedia = originalMatchMedia;
        }
    });

    it('positions tooltip using measured dimensions instead of hardcoded size', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        const originalInnerWidth = window.innerWidth;
        const originalInnerHeight = window.innerHeight;
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

        try {
            const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
            rectSpy.mockImplementation(function(this: HTMLElement): DOMRect {
                if (this.classList?.contains('file-path-link')) {
                    return makeRect(780, 120, 200, 22);
                }
                if (this.classList?.contains('file-preview-tooltip')) {
                    return makeRect(0, 0, 820, 320);
                }
                return makeRect(0, 0, 0, 0);
            });

            await import('../../src/react/shared/file-path/file-path-preview');
            await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

            const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
            expect(tooltip.style.left).toBe('164px');
        } finally {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalInnerWidth });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
        }
    });
});

describe('source-canvas routing for chat AI-response file-path links (AC-03)', () => {
    const PREVIEW_MODULE = '../../src/react/shared/file-path/file-path-preview';
    const FLAGS_MODULE = '../../src/react/featureFlags';

    // The preview module installs its click/hover delegation on `document.body`
    // at import time and never tears it down. Across `vi.resetModules()` +
    // re-import that accumulates listeners on the shared body. Swap in a fresh
    // <body> before each test (and after the block) so each import binds to a
    // clean element — giving true per-test isolation so the chat-vs-dialog
    // routing can be asserted exactly (and leaving a clean body for later
    // describes).
    function freshBody(): void {
        document.body = document.createElement('body');
    }

    beforeEach(() => {
        freshBody();
        vi.resetModules();
        vi.doUnmock(FLAGS_MODULE);
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);
    });

    afterEach(() => {
        vi.doUnmock(FLAGS_MODULE);
        vi.resetModules();
        vi.restoreAllMocks();
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        freshBody();
    });

    function clickLink(selector = '.file-path-link'): ReturnType<typeof vi.spyOn> {
        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
        const link = document.querySelector(selector) as HTMLElement;
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return dispatchSpy as any;
    }

    function eventCalls(dispatchSpy: ReturnType<typeof vi.spyOn>, eventType: string): any[] {
        return (dispatchSpy.mock.calls as any[]).filter(
            ([e]) => (e as Event)?.type === eventType
        );
    }

    it('portaled tool Markdown links retain their originating chat, owner, and source path', async () => {
        document.body.innerHTML = `
            <div data-chat-id="chat-a" data-ws-id="ws-1" data-source-file="/repo/notes/report.md">
                <span class="md-link" data-href="../data/report.csv">data</span>
            </div>
        `;
        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.md-link');
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')[0][0].detail).toMatchObject({
            filePath: '../data/report.csv', wsId: 'ws-1', chatId: 'chat-a', sourceFilePath: '/repo/notes/report.md',
        });
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('does not open a file viewer when the inline-image handler already claimed a linked image', async () => {
        document.body.innerHTML = `<div class="chat-message assistant" data-ws-id="ws-1">
            <a href="/repo/image.png"><img src="data:image/png;base64,AA==" /></a></div>`;
        await import(PREVIEW_MODULE);
        const image = document.querySelector('img')!;
        image.addEventListener('click', event => event.preventDefault());
        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
        image.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });

    it('leaves explicit download and custom-protocol anchors with their native handlers', async () => {
        document.body.innerHTML = `<div class="chat-message user" data-ws-id="ws-1">
            <a download href="/api/files/report.csv">download</a>
            <a href="vscode://file/placeholder.ts">editor</a>
        </div>`;
        await import(PREVIEW_MODULE);
        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
        for (const link of document.querySelectorAll('a')) {
            const event = new MouseEvent('click', { bubbles: true, cancelable: true });
            link.dispatchEvent(event);
            expect(event.defaultPrevented).toBe(false);
        }
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });

    it('flag ON + chat AI response → dispatches coc-open-source-canvas with line/range info', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}" data-line="42" data-end-line="58">foo.ts:42-58</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-source-canvas',
                detail: expect.objectContaining({
                    filePath: fullPath,
                    wsId: 'ws-1',
                    line: 42,
                    endLine: 58,
                }),
            })
        );
        // The floating dialog event must NOT fire for chat links when flag is ON.
        const reviewCalls = (dispatchSpy.mock.calls as any[]).filter(
            ([e]) => (e as Event)?.type === 'coc-open-markdown-review'
        );
        expect(reviewCalls.length).toBe(0);
    });

    it('flag ON + chat AI response, single :line → carries line, no endLine', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <span class="file-path-link" data-full-path="${fullPath}" data-line="42">foo.ts:42</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = (dispatchSpy.mock.calls as any[]).find(
            ([e]) => (e as Event)?.type === 'coc-open-source-canvas'
        );
        expect(call).toBeTruthy();
        expect(call[0].detail.line).toBe(42);
        expect(call[0].detail.endLine).toBeUndefined();
    });

    it('flag ON + chat AI response, bare path → opens canvas at top (no line)', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <span class="file-path-link" data-full-path="${fullPath}">foo.ts</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = (dispatchSpy.mock.calls as any[]).find(
            ([e]) => (e as Event)?.type === 'coc-open-source-canvas'
        );
        expect(call).toBeTruthy();
        expect(call[0].detail.filePath).toBe(fullPath);
        expect(call[0].detail.line).toBeUndefined();
        expect(call[0].detail.endLine).toBeUndefined();
    });

    it('flag ON + chat AI markdown anchor with non-path label → opens source canvas from href', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <a href="${fullPath}:42-58"><span class="label">queryBackgroundJobSessionIds</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: fullPath,
            wsId: 'ws-1',
            line: 42,
            endLine: 58,
        }));
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('flag ON + chat AI file:// anchor with #L hash → opens source canvas with a bare path and line', async () => {
        const href = 'file:///C:/workspace/sample-repo/src/lib/cache.ts#L798';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <a href="${href}"><span class="label">cache.ts#L798</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: 'C:/workspace/sample-repo/src/lib/cache.ts',
            wsId: 'ws-1',
            line: 798,
        }));
        expect(call[0].detail.endLine).toBeUndefined();
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('flag ON + chat AI md-link span with non-path label → opens source canvas from data-href', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1" data-source-file="/repo/docs/current.md">
                <span class="md-link" data-href="${fullPath}:42">
                    <span class="md-link-text">[open implementation]</span>
                    <span class="md-link-url">(${fullPath}:42)</span>
                </span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.md-link-text');

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: fullPath,
            wsId: 'ws-1',
            line: 42,
            sourceFilePath: '/repo/docs/current.md',
        }));
        expect(call[0].detail.endLine).toBeUndefined();
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('carries the content server of a thread result to the source canvas event', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="group-coc" data-chat-id="chat-o">
                <div data-file-link-server="id-arm">
                    <a href="/home/u/.coc/repos/group-coc/files/reports/clean%20up.md:7">report</a>
                </div>
            </div>
        `;
        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('a');
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')[0][0].detail).toMatchObject({
            filePath: '/home/u/.coc/repos/group-coc/files/reports/clean up.md', line: 7,
            wsId: 'group-coc', chatId: 'chat-o', serverIdentity: 'id-arm',
        });
    });

    it('opens a group-chat Markdown href in the read-only source viewer', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="group-ml">
                <span class="md-link" data-href="docs/guide.md">
                    <span class="md-link-text">guide</span>
                </span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.md-link-text');

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: 'docs/guide.md',
            wsId: 'group-ml',
        }));
        expect(call[0].detail.kind).toBeUndefined();
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('flag ON + user file path uses the same source event as assistant links', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message user">
                <span class="file-path-link" data-full-path="${fullPath}" data-line="42">foo.ts:42</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'coc-open-source-canvas' })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('flag ON but non-chat surface (tasks tree) → keeps floating dialog', async () => {
        const fullPath = '/repo/tasks/plan.md';
        document.body.innerHTML = `
            <div class="task-tree">
                <span class="file-path-link" data-full-path="${fullPath}">plan.md</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: { filePath: fullPath },
            })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });

    it('flag OFF + chat AI markdown anchor falls back to markdown review with original href', async () => {
        vi.doMock(FLAGS_MODULE, () => ({
            SHOW_WELCOME_TUTORIAL: true,
            SHOW_EXCALIDRAW_DIAGRAMS: true,
            SHOW_SOURCE_CANVAS_FOR_CHAT_LINKS: false,
            RALPH_MULTI_LOOP: false,
        }));

        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <a href="${fullPath}:42"><span class="label">open implementation</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: { filePath: `${fullPath}:42`, wsId: 'ws-1' },
            })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });

    it('flag OFF + chat AI response → falls back to floating dialog (coc-open-markdown-review)', async () => {
        vi.doMock(FLAGS_MODULE, () => ({
            SHOW_WELCOME_TUTORIAL: true,
            SHOW_EXCALIDRAW_DIAGRAMS: true,
            SHOW_SOURCE_CANVAS_FOR_CHAT_LINKS: false,
            RALPH_MULTI_LOOP: false,
        }));

        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}" data-line="42">foo.ts:42</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: { filePath: fullPath, wsId: 'ws-1' },
            })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });
});

describe('folder-canvas routing for chat AI-response directory links (AC-01/AC-03)', () => {
    const PREVIEW_MODULE = '../../src/react/shared/file-path/file-path-preview';
    const FLAGS_MODULE = '../../src/react/featureFlags';

    function freshBody(): void {
        document.body = document.createElement('body');
    }

    beforeEach(() => {
        freshBody();
        vi.resetModules();
        vi.doUnmock(FLAGS_MODULE);
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);
    });

    afterEach(() => {
        vi.doUnmock(FLAGS_MODULE);
        vi.resetModules();
        vi.restoreAllMocks();
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        freshBody();
    });

    function clickLink(selector = '.file-path-link'): ReturnType<typeof vi.spyOn> {
        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
        const link = document.querySelector(selector) as HTMLElement;
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return dispatchSpy as any;
    }

    function eventCalls(dispatchSpy: ReturnType<typeof vi.spyOn>, eventType: string): any[] {
        return (dispatchSpy.mock.calls as any[]).filter(
            ([e]) => (e as Event)?.type === eventType
        );
    }

    it('trailing-slash absolute path in assistant message → opens folder canvas (kind: dir)', async () => {
        const dirPath = '/repo/src/managers/';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${dirPath}">src/managers/</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: dirPath,
            wsId: 'ws-1',
            kind: 'dir',
        }));
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('trailing-slash markdown anchor (relative folder) in assistant message → opens folder canvas (kind: dir)', async () => {
        const dirPath = 'python/sglang/srt/managers/';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <a href="${dirPath}"><span class="label">managers folder</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: dirPath,
            wsId: 'ws-1',
            kind: 'dir',
        }));
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('folder links in user messages use the same directory event', async () => {
        const dirPath = '/repo/src/managers/';
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${dirPath}">src/managers/</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')[0][0].detail)
            .toMatchObject({ filePath: dirPath, kind: 'dir', wsId: 'ws-1' });
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('regression: a non-slash code path still opens the read-only file viewer (kind: code)', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}">foo.ts</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        // Code refs carry no `kind` (host defaults to the read-only viewer).
        expect(call[0].detail.kind).toBeUndefined();
        expect(call[0].detail.filePath).toBe(fullPath);
    });

    it('regression: a trailing-slash markdown note path still opens the editable note (kind: note)', async () => {
        // `.md/` is unusual but proves directory detection runs before markdown:
        // a real markdown note (no trailing slash) must NOT be mistaken for a folder.
        const fullPath = '/repo/docs/plan.md';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}" data-line="40">plan.md:40</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail.kind).toBe('note');
    });
});

describe('editable-note canvas routing for markdown chat links (AC-01)', () => {
    const PREVIEW_MODULE = '../../src/react/shared/file-path/file-path-preview';
    const FLAGS_MODULE = '../../src/react/featureFlags';

    function freshBody(): void {
        document.body = document.createElement('body');
    }

    beforeEach(() => {
        freshBody();
        vi.resetModules();
        vi.doUnmock(FLAGS_MODULE);
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);
    });

    afterEach(() => {
        vi.doUnmock(FLAGS_MODULE);
        vi.resetModules();
        vi.restoreAllMocks();
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        freshBody();
    });

    function mockFlagOff(): void {
        vi.doMock(FLAGS_MODULE, () => ({
            SHOW_WELCOME_TUTORIAL: true,
            SHOW_EXCALIDRAW_DIAGRAMS: true,
            SHOW_SOURCE_CANVAS_FOR_CHAT_LINKS: false,
            RALPH_MULTI_LOOP: false,
        }));
    }

    function clickLink(selector = '.file-path-link'): ReturnType<typeof vi.spyOn> {
        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
        const link = document.querySelector(selector) as HTMLElement;
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return dispatchSpy as any;
    }

    function eventCalls(dispatchSpy: ReturnType<typeof vi.spyOn>, eventType: string): any[] {
        return (dispatchSpy.mock.calls as any[]).filter(
            ([e]) => (e as Event)?.type === eventType
        );
    }

    // ── Flag ON ─────────────────────────────────────────────────────────────

    it('markdown + assistant message → source canvas as an editable note (kind: note)', async () => {
        const fullPath = '/repo/docs/plan.md';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}" data-line="40">plan.md:40</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: fullPath,
            wsId: 'ws-1',
            line: 40,
            kind: 'note',
        }));
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('markdown + USER message → source canvas as an editable note (widened beyond assistant)', async () => {
        const fullPath = '/repo/docs/note.markdown';
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}">note.markdown</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: fullPath,
            kind: 'note',
        }));
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('markdown md-link anchor in a chat message → editable note from data-href', async () => {
        const fullPath = '/repo/docs/spec.mdx';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1" data-source-file="/repo/docs/current.md">
                <span class="md-link" data-href="${fullPath}:12">
                    <span class="md-link-text">[open spec]</span>
                </span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.md-link-text');

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: fullPath,
            wsId: 'ws-1',
            line: 12,
            sourceFilePath: '/repo/docs/current.md',
            kind: 'note',
        }));
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('markdown + non-chat surface (tasks tree) → keeps floating dialog', async () => {
        const fullPath = '/repo/tasks/plan.md';
        document.body.innerHTML = `
            <div class="task-tree">
                <span class="file-path-link" data-full-path="${fullPath}">plan.md</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: { filePath: fullPath },
            })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });

    it('code + assistant message → read-only source canvas (no note kind)', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}" data-line="42">foo.ts:42</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail.filePath).toBe(fullPath);
        expect(call[0].detail.kind).toBeUndefined();
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('code + USER message uses the shared file-opening event', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="chat-message user">
                <span class="file-path-link" data-full-path="${fullPath}">foo.ts</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'coc-open-source-canvas' })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('code + non-chat surface → keeps floating dialog', async () => {
        const fullPath = '/repo/src/foo.ts';
        document.body.innerHTML = `
            <div class="task-tree">
                <span class="file-path-link" data-full-path="${fullPath}">foo.ts</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'coc-open-markdown-review' })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });

    // ── Flag OFF → every chat link falls back to the floating dialog ─────────

    it('flag OFF + markdown + assistant message → floating dialog', async () => {
        mockFlagOff();
        const fullPath = '/repo/docs/plan.md';
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-1">
                <span class="file-path-link" data-full-path="${fullPath}">plan.md</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: { filePath: fullPath, wsId: 'ws-1' },
            })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });

    it('flag OFF + markdown + USER message → floating dialog', async () => {
        mockFlagOff();
        const fullPath = '/repo/docs/plan.md';
        document.body.innerHTML = `
            <div class="chat-message user">
                <span class="file-path-link" data-full-path="${fullPath}">plan.md</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink();

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'coc-open-markdown-review' })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });
});

describe('CoC note hrefs open the editable note canvas for user + assistant (screenshot path shape)', () => {
    const PREVIEW_MODULE = '../../src/react/shared/file-path/file-path-preview';
    const FLAGS_MODULE = '../../src/react/featureFlags';

    // The screenshot link points at a CoC note under the workspace clone storage.
    // `linkifyFilePaths` keeps the absolute path in `data-full-path` and only
    // shortens the *display* text to the `~/.coc/...` tilde form via
    // `shortenFilePath`, so the clicked element is a `.file-path-link` span.
    const NOTE_ABS = '/Users/yihengtao/.coc/repos/ws-hcv3mg/notes/Plans/SourceCanvas/chat-note-links.md';
    const NOTE_TILDE = '~/.coc/repos/ws-hcv3mg/notes/Plans/SourceCanvas/chat-note-links.md';

    function freshBody(): void {
        document.body = document.createElement('body');
    }

    beforeEach(() => {
        freshBody();
        vi.resetModules();
        vi.doUnmock(FLAGS_MODULE);
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);
    });

    afterEach(() => {
        vi.doUnmock(FLAGS_MODULE);
        vi.resetModules();
        vi.restoreAllMocks();
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        freshBody();
    });

    function clickLink(selector: string): ReturnType<typeof vi.spyOn> {
        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
        const link = document.querySelector(selector) as HTMLElement;
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return dispatchSpy as any;
    }

    function eventCalls(dispatchSpy: ReturnType<typeof vi.spyOn>, eventType: string): any[] {
        return (dispatchSpy.mock.calls as any[]).filter(
            ([e]) => (e as Event)?.type === eventType
        );
    }

    function expectNoteCanvas(dispatchSpy: ReturnType<typeof vi.spyOn>, expectedFilePath: string): void {
        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: expectedFilePath,
            kind: 'note',
        }));
        // Must NOT fall back to the floating markdown-review dialog.
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    }

    it('screenshot shape: USER-message `.file-path-link` note → editable note canvas (no fallback)', async () => {
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-hcv3mg">
                <span class="file-path-link" data-full-path="${NOTE_ABS}" title="${NOTE_ABS}">${NOTE_TILDE}</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.file-path-link');

        const call = eventCalls(dispatchSpy, 'coc-open-source-canvas')[0];
        expect(call).toBeTruthy();
        expect(call[0].detail).toEqual(expect.objectContaining({
            filePath: NOTE_ABS,
            wsId: 'ws-hcv3mg',
            kind: 'note',
        }));
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('screenshot shape: ASSISTANT-message `.file-path-link` note → editable note canvas (parity)', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-hcv3mg">
                <span class="file-path-link" data-full-path="${NOTE_ABS}" title="${NOTE_ABS}">${NOTE_TILDE}</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.file-path-link');

        expectNoteCanvas(dispatchSpy, NOTE_ABS);
    });

    it('USER-message markdown `<a href>` note anchor → editable note canvas (consistency with assistant)', async () => {
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-hcv3mg">
                <a href="${NOTE_ABS}"><span class="label">open plan note</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        expectNoteCanvas(dispatchSpy, NOTE_ABS);
    });

    it('USER-message tilde note href `~/.coc/repos/<wsId>/notes/.../*.md` → note canvas before any fallback', async () => {
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-hcv3mg">
                <a href="${NOTE_TILDE}"><span class="label">open plan note</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        expectNoteCanvas(dispatchSpy, NOTE_TILDE);
    });

    it('ASSISTANT-message tilde note href anchor → note canvas (parity)', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant" data-ws-id="ws-hcv3mg">
                <a href="${NOTE_TILDE}"><span class="label">open plan note</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        expectNoteCanvas(dispatchSpy, NOTE_TILDE);
    });

    it('user non-Markdown anchors use the same file route, retaining chat identity', async () => {
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-hcv3mg" data-chat-id="chat-a">
                <a href="/repo/src/foo.ts"><span class="label">open source</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')[0][0].detail)
            .toMatchObject({ filePath: '/repo/src/foo.ts', chatId: 'chat-a' });
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('pasted dashboard-origin source links open the file viewer at the line, with the bubble owner', async () => {
        const origin = window.location.origin;
        const { chatMarkdownToHtml } = await import('../../src/react/features/chat/conversation/markdownHtml');
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-remote-clone" data-chat-id="chat-a">
                ${chatMarkdownToHtml(`> [billing.rs:316](${origin}/crates/api/src/billing.rs:316)`)}
                <span class="md-link" data-href="${origin}/src/a.rs:3-9">a.rs</span>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('a');
        clickLink('.md-link');

        const calls = eventCalls(dispatchSpy, 'coc-open-source-canvas');
        expect(calls[0][0].detail).toMatchObject({
            filePath: 'crates/api/src/billing.rs', line: 316, wsId: 'ws-remote-clone', chatId: 'chat-a',
        });
        expect(calls[1][0].detail).toMatchObject({
            filePath: 'src/a.rs', line: 3, endLine: 9, wsId: 'ws-remote-clone',
        });
        expect(eventCalls(dispatchSpy, 'coc-open-browser-url')).toHaveLength(0);
    });

    it('USER-message external `<a href>` is NOT diverted to the note canvas (external handling unchanged)', async () => {
        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-hcv3mg">
                <a href="https://example.com/notes/plan.md"><span class="label">external</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
        expect(eventCalls(dispatchSpy, 'coc-open-markdown-review')).toHaveLength(0);
    });

    it('flag OFF: USER-message note anchor falls back to floating markdown review (not native/external)', async () => {
        vi.doMock(FLAGS_MODULE, () => ({
            SHOW_WELCOME_TUTORIAL: true,
            SHOW_EXCALIDRAW_DIAGRAMS: true,
            SHOW_SOURCE_CANVAS_FOR_CHAT_LINKS: false,
            RALPH_MULTI_LOOP: false,
        }));

        document.body.innerHTML = `
            <div class="chat-message user" data-ws-id="ws-hcv3mg">
                <a href="${NOTE_ABS}"><span class="label">open plan note</span></a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const dispatchSpy = clickLink('.label');

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-open-markdown-review',
                detail: expect.objectContaining({ filePath: NOTE_ABS, wsId: 'ws-hcv3mg' }),
            })
        );
        expect(eventCalls(dispatchSpy, 'coc-open-source-canvas')).toHaveLength(0);
    });
});

function mockWorkspaceAndDirectoryPreview(fetchMock: ReturnType<typeof vi.fn>, overrides?: {
    dirName?: string;
    entries?: { name: string; isDirectory: boolean }[];
    totalEntries?: number;
    truncated?: boolean;
}) {
    // Use URL-based routing to handle accumulated event listeners from prior test imports
    fetchMock.mockImplementation((url: string) => {
        if (url.includes('/files/preview')) {
            return Promise.resolve({
                ok: true,
                json: async () => ({
                    type: 'directory',
                    path: '/Users/test/Documents/Projects/shortcuts/src',
                    dirName: overrides?.dirName ?? 'src',
                    entries: overrides?.entries ?? [
                        { name: 'components', isDirectory: true },
                        { name: 'index.ts', isDirectory: false },
                    ],
                    totalEntries: overrides?.totalEntries ?? 2,
                    truncated: overrides?.truncated ?? false,
                }),
            });
        }
        return Promise.resolve({
            ok: true,
            json: async () => ({
                workspaces: [{ id: 'ws-1', rootPath: '/Users/test/Documents/Projects/shortcuts' }],
            }),
        });
    });
}

async function hoverAndWaitForDirectory(link: HTMLElement) {
    link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    // Directory rendering requires extra microtask flushes for the promise chain
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('directory hover preview', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('renders directory entry list with icons', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            dirName: 'src',
            entries: [
                { name: 'components', isDirectory: true },
                { name: 'utils', isDirectory: true },
                { name: 'app.ts', isDirectory: false },
            ],
            totalEntries: 3,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        const link = document.querySelector('.file-path-link') as HTMLElement;
        await hoverAndWaitForDirectory(link);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip).not.toBeNull();

        const entries = document.querySelectorAll('.file-preview-dir-entry');
        expect(entries.length).toBe(3);

        const icons = document.querySelectorAll('.file-preview-dir-icon');
        expect(icons[0].textContent).toBe('\uD83D\uDCC1');
        expect(icons[1].textContent).toBe('\uD83D\uDCC1');
        expect(icons[2].textContent).toBe('\uD83D\uDCC4');
    });

    it('shows summary line with folder and file counts', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: [
                { name: 'dir1', isDirectory: true },
                { name: 'dir2', isDirectory: true },
                { name: 'dir3', isDirectory: true },
                { name: 'a.ts', isDirectory: false },
                { name: 'b.ts', isDirectory: false },
            ],
            totalEntries: 5,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.textContent).toContain('3 folders, 2 files');
    });

    it('shows truncation indicator for large directories', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: [{ name: 'a.ts', isDirectory: false }],
            totalEntries: 47,
            truncated: true,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.textContent).toContain('47 total');
    });

    it('shows singular form for 1 folder, 1 file', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: [
                { name: 'sub', isDirectory: true },
                { name: 'index.ts', isDirectory: false },
            ],
            totalEntries: 2,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.textContent).toContain('1 folder, 1 file');
    });
});

describe('tooltip scroll behavior', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('stops wheel event propagation on tooltip', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: Array.from({ length: 20 }, (_, i) => ({
                name: `file${i}.ts`,
                isDirectory: false,
            })),
            totalEntries: 20,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip).not.toBeNull();

        const wheelEvent = new WheelEvent('wheel', { bubbles: true, cancelable: true });
        const stopSpy = vi.spyOn(wheelEvent, 'stopPropagation');
        tooltip.dispatchEvent(wheelEvent);

        expect(stopSpy).toHaveBeenCalled();
    });

    it('keeps tooltip visible while scroll activity is ongoing', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: Array.from({ length: 20 }, (_, i) => ({
                name: `file${i}.ts`,
                isDirectory: false,
            })),
            totalEntries: 20,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.style.display).toBe('block');

        // Simulate scroll on tooltip body (capture phase listener)
        const body = tooltip.querySelector('.file-preview-tooltip-body') as HTMLElement;
        body.dispatchEvent(new Event('scroll', { bubbles: true }));

        // Now fire mouseleave — tooltip should remain visible because isScrollingTooltip is true
        tooltip.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));

        // Advance past the hide delay (200ms) — tooltip should still be visible
        await vi.advanceTimersByTimeAsync(250);
        expect(tooltip.style.display).toBe('block');

        // Advance past the scrollEnd timer (150ms) — then the deferred hide kicks in
        await vi.advanceTimersByTimeAsync(200);
        expect(tooltip.style.display).toBe('none');
    });

    it('body scroll guard handles non-bubbling scroll events (real browser behavior)', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: Array.from({ length: 20 }, (_, i) => ({
                name: `file${i}.ts`,
                isDirectory: false,
            })),
            totalEntries: 20,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.style.display).toBe('block');

        // Dispatch non-bubbling scroll (matches real browser behavior)
        const body = tooltip.querySelector('.file-preview-tooltip-body') as HTMLElement;
        body.dispatchEvent(new Event('scroll', { bubbles: false }));

        // mouseleave should not dismiss while scrolling
        tooltip.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(250);
        expect(tooltip.style.display).toBe('block');

        // After scroll-end timer, tooltip hides
        await vi.advanceTimersByTimeAsync(200);
        expect(tooltip.style.display).toBe('none');
    });

    it('mousedown on tooltip prevents mouseleave from dismissing (scrollbar click timing gap)', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: Array.from({ length: 20 }, (_, i) => ({ name: `file${i}.ts`, isDirectory: false })),
            totalEntries: 20,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.style.display).toBe('block');

        // Simulate pressing mouse button on the tooltip (e.g. clicking the scrollbar)
        tooltip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

        // mouseleave fires before scroll (the timing gap) — tooltip should remain visible
        tooltip.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true, buttons: 0 }));
        await vi.advanceTimersByTimeAsync(250);
        expect(tooltip.style.display).toBe('block');

        // mouseup on document clears the flag and schedules hide (mouse already left)
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        // 150ms (scrollEnd timer) + 200ms (hide timer) = 350ms total
        await vi.advanceTimersByTimeAsync(400);
        expect(tooltip.style.display).toBe('none');
    });

    it('mouseleave with buttons pressed does not dismiss tooltip', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: [{ name: 'a.ts', isDirectory: false }],
            totalEntries: 1,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.style.display).toBe('block');

        // Fire mouseleave while a mouse button is still held (buttons: 1)
        tooltip.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true, buttons: 1 }));
        await vi.advanceTimersByTimeAsync(250);
        expect(tooltip.style.display).toBe('block');
    });

    it('mouseup on document clears flag and keeps tooltip if mouse is still inside', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">src</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndDirectoryPreview(fetchMock, {
            entries: [{ name: 'a.ts', isDirectory: false }],
            totalEntries: 1,
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForDirectory(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip.style.display).toBe('block');

        // Set scroll guard via mousedown
        tooltip.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

        // mouseup fires — since mouse is still hovering the tooltip (:hover matches in jsdom),
        // the tooltip should not be hidden.
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        // Advance past the 150ms scrollEnd timer
        await vi.advanceTimersByTimeAsync(200);
        // tooltip remains visible (mouse didn't leave)
        expect(tooltip.style.display).toBe('block');
    });
});

describe('tooltip dynamic max-height clamping', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('sets maxHeight based on available viewport space below trigger', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });

        try {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement): DOMRect {
                if (this.classList?.contains('file-path-link')) {
                    // Trigger near top: plenty of space below
                    return makeRect(100, 50, 200, 20);
                }
                if (this.classList?.contains('file-preview-tooltip')) {
                    return makeRect(0, 0, 600, 300);
                }
                return makeRect(0, 0, 0, 0);
            });

            await import('../../src/react/shared/file-path/file-path-preview');
            await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

            const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
            // top = 50 + 20 + 6 = 76; available = 800 - 76 - 16 = 708; clamped to 560
            expect(tooltip.style.maxHeight).toBe('560px');
        } finally {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 0 });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
        }
    });

    it('clamps maxHeight to remaining space when trigger is near bottom', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });

        try {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement): DOMRect {
                if (this.classList?.contains('file-path-link')) {
                    // Trigger near bottom: limited space below, tooltip repositions above
                    return makeRect(100, 500, 200, 20);
                }
                if (this.classList?.contains('file-preview-tooltip')) {
                    return makeRect(0, 0, 600, 400);
                }
                return makeRect(0, 0, 0, 0);
            });

            await import('../../src/react/shared/file-path/file-path-preview');
            await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

            const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
            const maxH = parseInt(tooltip.style.maxHeight, 10);
            // Should be clamped, not the full 560px default
            expect(maxH).toBeGreaterThanOrEqual(80);
            expect(maxH).toBeLessThanOrEqual(560);
        } finally {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 0 });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
        }
    });

    it('enforces minimum maxHeight of 80px even in tight viewport', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 100 });

        try {
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement): DOMRect {
                if (this.classList?.contains('file-path-link')) {
                    return makeRect(100, 50, 200, 20);
                }
                if (this.classList?.contains('file-preview-tooltip')) {
                    return makeRect(0, 0, 600, 80);
                }
                return makeRect(0, 0, 0, 0);
            });

            await import('../../src/react/shared/file-path/file-path-preview');
            await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

            const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
            expect(parseInt(tooltip.style.maxHeight, 10)).toBeGreaterThanOrEqual(80);
        } finally {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 0 });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
        }
    });
});

describe('goto-file button for tasks-panel files', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    function mockWorkspaceAndTaskFilePreview(fetchMock: ReturnType<typeof vi.fn>, taskPath: string) {
        fetchMock.mockImplementation((url: string) => {
            if (url.includes('/files/preview')) {
                return Promise.resolve({
                    ok: true,
                    json: async () => ({
                        path: taskPath,
                        fileName: taskPath.split('/').pop() ?? 'file.md',
                        lines: ['# Plan'],
                        totalLines: 1,
                        truncated: false,
                    }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: async () => ({
                    workspaces: [{ id: 'ws-1', rootPath: '/data/repos/abc' }],
                }),
            });
        });
    }

    async function hoverAndWaitForTaskFile(link: HTMLElement) {
        link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(300);
        for (let i = 0; i < 10; i++) await Promise.resolve();
    }

    it('shows goto button for task file paths', async () => {
        const taskPath = '/data/repos/abc/tasks/coc/plan.md';
        document.body.innerHTML = `
            <span class="file-path-link" data-full-path="${taskPath}">plan.md</span>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndTaskFilePreview(fetchMock, taskPath);
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForTaskFile(document.querySelector('.file-path-link') as HTMLElement);

        const btn = document.querySelector('.file-preview-goto-btn');
        expect(btn).not.toBeNull();
        expect(btn?.getAttribute('data-task-path')).toBe('coc/plan.md');
    });

    it('does not show goto button for non-task files', async () => {
        const fullPath = '/Users/test/projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
        `;

        const fetchMock = vi.fn().mockImplementation((url: string) => {
            if (url.includes('/files/preview')) {
                return Promise.resolve({
                    ok: true,
                    json: async () => ({
                        path: fullPath,
                        fileName: 'app.ts',
                        lines: ['const x = 1;'],
                        totalLines: 1,
                        truncated: false,
                    }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: async () => ({
                    workspaces: [{ id: 'ws-1', rootPath: '/Users/test/projects/shortcuts' }],
                }),
            });
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForTaskFile(document.querySelector('.file-path-link') as HTMLElement);

        expect(document.querySelector('.file-preview-goto-btn')).toBeNull();
    });

    it('dispatches coc-reveal-in-panel event when goto button is clicked', async () => {
        const taskPath = '/data/repos/abc/tasks/coc/feature/plan.md';
        document.body.innerHTML = `
            <span class="file-path-link" data-full-path="${taskPath}">plan.md</span>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndTaskFilePreview(fetchMock, taskPath);
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWaitForTaskFile(document.querySelector('.file-path-link') as HTMLElement);

        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');
        const btn = document.querySelector('.file-preview-goto-btn') as HTMLElement;
        expect(btn).not.toBeNull();
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

        expect(dispatchSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'coc-reveal-in-panel',
                detail: { filePath: 'coc/feature/plan.md' },
            })
        );
    });
});

describe('file-preview-tooltip CSS rules', () => {
    const cssPath = resolve(__dirname, '../../src/tailwind.css');
    const css = readFileSync(cssPath, 'utf-8');

    function extractBlock(selector: string): string {
        const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(escaped + '\\s*\\{([^}]+)\\}');
        const m = css.match(re);
        return m ? m[1] : '';
    }

    it('uses responsive 80vw width', () => {
        const block = extractBlock('.file-preview-tooltip');
        expect(block).toContain('width: min(80vw, 960px)');
    });

    it('uses responsive max height to avoid viewport overflow', () => {
        const block = extractBlock('.file-preview-tooltip');
        expect(block).toContain('max-height: min(75vh, 560px)');
    });

    it('tooltip body has min-height: 0 for flex scroll containment', () => {
        const block = extractBlock('.file-preview-tooltip-body');
        expect(block).toContain('min-height: 0');
    });

    it('tooltip has min-height for small directories', () => {
        const block = extractBlock('.file-preview-tooltip');
        expect(block).toContain('min-height: 80px');
    });

    // Regression: hint text must wrap inside the viewport, never ellipsize/clip.
    it('hint body wraps long unbroken paths instead of ellipsizing', () => {
        const block = extractBlock('.file-path-link-hint');
        expect(block).toContain('overflow-wrap: anywhere');
        expect(block).toContain('white-space: pre-wrap');
        expect(block).toContain('overflow: auto');
        expect(block).not.toContain('text-overflow');
        expect(block).not.toContain('nowrap');
    });

    it('hint tooltip width is constrained to the viewport', () => {
        const block = extractBlock('.file-preview-tooltip--hint');
        expect(block).toContain('max-width: min(calc(100vw - 16px), 640px)');
    });

    it('tooltip CSS does not override pointer-events to auto', () => {
        const block = extractBlock('.file-preview-tooltip');
        expect(block).not.toContain('pointer-events: auto');
    });
});

describe('tooltip non-overlapping vertical safe zone (Fix 1)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('above placement: bottom of tooltip does not exceed link top - gap', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 600 });

        // Link near bottom forces above placement
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement): DOMRect {
            if (this.classList?.contains('file-path-link')) {
                return makeRect(100, 520, 200, 20); // bottom = 540
            }
            if (this.classList?.contains('file-preview-tooltip')) {
                return makeRect(0, 0, 600, 300);
            }
            return makeRect(0, 0, 0, 0);
        });

        try {
            await import('../../src/react/shared/file-path/file-path-preview');
            await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

            const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
            const top = parseFloat(tooltip.style.top);
            const maxHeight = parseFloat(tooltip.style.maxHeight);

            // rect.top=520, gap=6 → bottom edge must be ≤ 514
            expect(top + maxHeight).toBeLessThanOrEqual(514);
        } finally {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 0 });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
        }
    });

    it('falls back to below placement when above space is insufficient', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 300 });

        // Link near both top and bottom so above maxHeight < 80 → fall back to below
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement): DOMRect {
            if (this.classList?.contains('file-path-link')) {
                return makeRect(100, 60, 200, 20); // bottom=80, top=60
            }
            if (this.classList?.contains('file-preview-tooltip')) {
                return makeRect(0, 0, 600, 400);
            }
            return makeRect(0, 0, 0, 0);
        });

        try {
            await import('../../src/react/shared/file-path/file-path-preview');
            await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

            const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
            const top = parseFloat(tooltip.style.top);
            const maxHeight = parseFloat(tooltip.style.maxHeight);

            // When above space < 80px and fall-back to below: top should be >= rect.bottom + gap = 86
            expect(top).toBeGreaterThanOrEqual(86);
            expect(maxHeight).toBeGreaterThanOrEqual(80);
        } finally {
            Object.defineProperty(window, 'innerWidth', { configurable: true, value: 0 });
            Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 });
        }
    });
});

describe('pointer-events grace period on tooltip show (Fix 2)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('tooltip has pointer-events:none immediately after hover', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');

        const link = document.querySelector('.file-path-link') as HTMLElement;
        link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        // Advance just past HOVER_DELAY_MS (250) but not past the 150ms pointer-events timer
        await vi.advanceTimersByTimeAsync(260);
        await Promise.resolve();

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip?.style.pointerEvents).toBe('none');
    });

    it('pointer-events is restored after 150ms grace period', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');

        const link = document.querySelector('.file-path-link') as HTMLElement;
        link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        // Advance past HOVER_DELAY_MS + 150ms grace period + microtasks
        await vi.advanceTimersByTimeAsync(450);
        await Promise.resolve();
        await Promise.resolve();

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip?.style.pointerEvents).toBe('');
    });
});

describe('click-through fallback on tooltip click (Fix 3)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.resetModules();
        document.body.innerHTML = '';
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('clicking tooltip body dispatches open event for underlying link', async () => {
        const fullPath = '/Users/test/Documents/Projects/shortcuts/src/app.ts';
        document.body.innerHTML = `
            <div>
                <span class="file-path-link" data-full-path="${fullPath}">app.ts</span>
            </div>
        `;

        const fetchMock = vi.fn();
        mockWorkspaceAndPreview(fetchMock);
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');
        await hoverAndWait(document.querySelector('.file-path-link') as HTMLElement);

        const tooltip = document.querySelector('.file-preview-tooltip') as HTMLElement;
        expect(tooltip).not.toBeNull();

        const link = document.querySelector('.file-path-link') as HTMLElement;

        // jsdom does not implement elementFromPoint — stub it on the document
        const originalEFP = (document as any).elementFromPoint;
        (document as any).elementFromPoint = (_x: number, _y: number) => link;

        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');

        try {
            // Click on tooltip body (not a button/anchor)
            const tooltipBody = tooltip.querySelector('.file-preview-tooltip-body') as HTMLElement;
            tooltipBody.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 150, clientY: 300 }));

            expect(dispatchSpy).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'coc-open-markdown-review',
                    detail: { filePath: fullPath },
                })
            );
        } finally {
            (document as any).elementFromPoint = originalEFP;
        }
    });

    it('clicking a button inside tooltip does not trigger click-through', async () => {
        const fullPath = '/data/repos/abc/tasks/coc/plan.md';
        document.body.innerHTML = `
            <span class="file-path-link" data-full-path="${fullPath}">plan.md</span>
        `;

        const fetchMock = vi.fn().mockImplementation((url: string) => {
            if (url.includes('/files/preview')) {
                return Promise.resolve({
                    ok: true,
                    json: async () => ({
                        path: fullPath,
                        fileName: 'plan.md',
                        lines: ['# Plan'],
                        totalLines: 1,
                        truncated: false,
                    }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: async () => ({
                    workspaces: [{ id: 'ws-1', rootPath: '/data/repos/abc' }],
                }),
            });
        });
        vi.stubGlobal('fetch', fetchMock as any);

        await import('../../src/react/shared/file-path/file-path-preview');

        const link = document.querySelector('.file-path-link') as HTMLElement;
        link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(300);
        for (let i = 0; i < 10; i++) await Promise.resolve();

        const originalEFP = (document as any).elementFromPoint;
        (document as any).elementFromPoint = (_x: number, _y: number) => link;

        const dispatchSpy = vi.spyOn(window, 'dispatchEvent');

        try {
            // Click the goto button — should dispatch coc-reveal-in-panel, NOT coc-open-markdown-review via click-through
            const btn = document.querySelector('.file-preview-goto-btn') as HTMLElement;
            if (btn) {
                btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 150, clientY: 300 }));
                const openCalls = dispatchSpy.mock.calls.filter(
                    ([e]: any[]) => (e as Event)?.type === 'coc-open-markdown-review'
                );
                expect(openCalls.length).toBe(0);
            }
        } finally {
            (document as any).elementFromPoint = originalEFP;
        }
    });
});

describe('conversation-bubble anchor source hint (chat-link-source-hint)', () => {
    const PREVIEW_MODULE = '../../src/react/shared/file-path/file-path-preview';

    function freshBody(): void {
        document.body = document.createElement('body');
    }

    beforeEach(() => {
        vi.useFakeTimers();
        freshBody();
        vi.resetModules();
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
            ok: true,
            json: async () => ({ workspaces: [] }),
        }) as any);
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        delete (window as any).__COC_FILE_PATH_PREVIEW_DELEGATION__;
        freshBody();
    });

    async function hover(el: HTMLElement) {
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(300);
        await Promise.resolve();
    }

    function tooltip(): HTMLElement | null {
        return document.querySelector('.file-preview-tooltip') as HTMLElement | null;
    }

    it('shows the raw internal note/file path as a bare hint on hover', async () => {
        const href = '~/.coc/repos/ws-1/notes/Plans/chat-note-links.md';
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <a href="${href}">open plan note</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        await hover(document.querySelector('a') as HTMLElement);

        const tip = tooltip();
        expect(tip).not.toBeNull();
        expect(tip?.style.display).toBe('block');
        // Bare target only — no "Opens note:" / "Go to:" prefix.
        expect(tip?.textContent?.trim()).toBe(href);
        expect(tip?.classList.contains('file-preview-tooltip--hint')).toBe(true);
    });

    it('shows the full URL as a bare hint for external links', async () => {
        const href = 'https://example.com/docs/guide?x=1#frag';
        document.body.innerHTML = `
            <div class="chat-message user">
                <a href="${href}" target="_blank" rel="noopener noreferrer">the guide</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        await hover(document.querySelector('a') as HTMLElement);

        const tip = tooltip();
        expect(tip).not.toBeNull();
        expect(tip?.textContent?.trim()).toBe(href);
    });

    it('hides the hint on mouse-out', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <a href="https://example.com/">x</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const anchor = document.querySelector('a') as HTMLElement;
        await hover(anchor);
        expect(tooltip()?.style.display).toBe('block');

        anchor.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
        await vi.advanceTimersByTimeAsync(300);
        expect(tooltip()?.style.display).toBe('none');
    });

    it('does NOT show the bare hint for `.file-path-link` spans (rich preview unchanged)', async () => {
        // A file-path span rendered as an anchor must keep its rich content
        // preview, not the bare-href hint.
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <a href="/repo/src/foo.ts" class="file-path-link" data-full-path="/repo/src/foo.ts">foo.ts</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        await hover(document.querySelector('a') as HTMLElement);

        const tip = tooltip();
        // Either no tooltip yet, or if one exists it must not be the hint variant.
        if (tip && tip.style.display === 'block') {
            expect(tip.classList.contains('file-preview-tooltip--hint')).toBe(false);
        }
    });

    it('skips links that show their own hover card (PR chips)', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <a href="https://github.com/acme/app/pull/1548" data-hover-card="">PR #1548</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        await hover(document.querySelector('a') as HTMLElement);

        const tip = tooltip();
        expect(!tip || tip.style.display !== 'block').toBe(true);
    });

    it('ignores in-page `#` anchors (no useful target)', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <a href="#/process/abc">jump</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        await hover(document.querySelector('a') as HTMLElement);

        const tip = tooltip();
        expect(tip === null || tip.style.display === 'none').toBe(true);
    });

    it('ignores anchors outside a conversation bubble', async () => {
        document.body.innerHTML = `
            <div class="not-a-chat">
                <a href="https://example.com/">x</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        await hover(document.querySelector('a') as HTMLElement);

        const tip = tooltip();
        expect(tip === null || tip.style.display === 'none').toBe(true);
    });

    // Regression: the hint used to be a nowrap + ellipsis single line, so long
    // managed note paths (saved plans) were cut and the filename was unreadable.
    it.each([
        ['saved-plan absolute POSIX path', '/Users/someone/.coc/repos/ws-v2-ee162475bdb9d6a81d02758a/notes/Plans/run-ai-setup/simplification-plan-for-ai-setup-routes.md'],
        ['Windows absolute path', 'C:/Users/someone/.coc/repos/ws-v2-ee162475bdb9d6a81d02758a/notes/Plans/run-ai-setup/simplification-plan.md'],
        ['file reference with line/column suffix', 'packages/coc/src/server/spa/client/react/shared/file-path/file-path-preview.ts:812:5'],
    ])('shows the complete, unshortened target for a %s', async (_label, href) => {
        document.body.innerHTML = `
            <div class="chat-message assistant">
                <a href="${href}">simplification plan</a>
            </div>
        `;

        await import(PREVIEW_MODULE);
        const anchor = document.querySelector('a') as HTMLElement;
        await hover(anchor);

        const body = tooltip()?.querySelector('.file-path-link-hint');
        expect(body?.textContent).toBe(href);
        expect(body?.textContent).not.toContain('\u2026');
        // Link destination is untouched.
        expect(anchor.getAttribute('href')).toBe(href);
    });

    it('shows the full hint when the link gets keyboard focus and hides it on blur', async () => {
        const href = '/Users/someone/.coc/repos/ws-v2-ee162475bdb9d6a81d02758a/notes/Plans/run-ai-setup/plan.md';
        document.body.innerHTML = `
            <div class="chat-message assistant"><a href="${href}">plan</a></div>
        `;

        await import(PREVIEW_MODULE);
        const anchor = document.querySelector('a') as HTMLAnchorElement;
        vi.spyOn(anchor, 'matches').mockImplementation(function (this: Element, sel: string) {
            return sel === ':focus-visible' ? true : Element.prototype.matches.call(this, sel);
        });
        anchor.focus();

        expect(tooltip()?.style.display).toBe('block');
        expect(tooltip()?.querySelector('.file-path-link-hint')?.textContent).toBe(href);

        anchor.blur();
        expect(tooltip()?.style.display).toBe('none');
    });

    it('does not pop the hint for mouse (non-keyboard) focus', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant"><a href="/repo/a.md">a</a></div>
        `;

        await import(PREVIEW_MODULE);
        const anchor = document.querySelector('a') as HTMLAnchorElement;
        vi.spyOn(anchor, 'matches').mockImplementation(function (this: Element, sel: string) {
            return sel === ':focus-visible' ? false : Element.prototype.matches.call(this, sel);
        });
        anchor.focus();

        const tip = tooltip();
        expect(tip === null || tip.style.display === 'none').toBe(true);
    });

    it('Escape dismisses a visible hint', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant"><a href="/repo/a.md">a</a></div>
        `;

        await import(PREVIEW_MODULE);
        await hover(document.querySelector('a') as HTMLElement);
        expect(tooltip()?.style.display).toBe('block');

        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        expect(tooltip()?.style.display).toBe('none');
    });

    it('does not register hover listeners on mobile (pointer: coarse)', async () => {
        document.body.innerHTML = `
            <div class="chat-message assistant"><a href="https://example.com/">x</a></div>
        `;

        const originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn().mockImplementation((query: string) => ({
            matches: query === '(pointer: coarse)',
            media: query,
            onchange: null,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));

        try {
            await import(PREVIEW_MODULE);
            await hover(document.querySelector('a') as HTMLElement);
            const tip = tooltip();
            expect(tip === null || tip.style.display === 'none').toBe(true);
        } finally {
            window.matchMedia = originalMatchMedia;
        }
    });
});
