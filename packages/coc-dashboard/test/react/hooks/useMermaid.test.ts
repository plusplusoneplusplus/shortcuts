/**
 * useMermaid sizing, zoom, fit and full-screen behavior.
 *
 * Regression: diagrams that Mermaid emits with `width="100%"` (sequence, class,
 * gantt, ...) collapsed to a ~300px SVG, and zoom used a CSS transform inside an
 * `overflow: hidden` viewport, so zoomed diagrams were clipped vertically.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import {
    getMermaidFitScale,
    getMermaidNaturalSize,
    useMermaid,
} from '../../../src/react/hooks/ui/useMermaid';

const NATURAL_WIDTH = 1200;
const NATURAL_HEIGHT = 600;

function containerHtml(source: string): string {
    return '<div class="mermaid-container">' +
        '<div class="mermaid-header">Mermaid Diagram</div>' +
        '<div class="mermaid-content"></div>' +
        '<div class="mermaid-source"><code>' + source + '</code></div>' +
        '</div>';
}

/** Fake runtime that renders like Mermaid with useMaxWidth: true. */
function installFakeMermaid(): void {
    // jsdom has no matchMedia, which the loader asks when the page names no theme.
    document.documentElement.setAttribute('data-theme', 'light');
    (globalThis as any).mermaid = {
        initialize: vi.fn(),
        run: vi.fn(async ({ nodes }: { nodes: NodeListOf<Element> }) => {
            nodes.forEach((node) => {
                node.innerHTML =
                    `<svg width="100%" viewBox="0 0 ${NATURAL_WIDTH} ${NATURAL_HEIGHT}" ` +
                    `style="max-width: ${NATURAL_WIDTH}px;"></svg>`;
            });
        }),
    };
}

let viewportWidth = 0;

const SOURCE = 'sequenceDiagram\n  A->>B: hi';

async function renderDiagram(onOpen: ((source: string) => void) | null = null, source = SOURCE) {
    const root = document.createElement('div');
    root.innerHTML = containerHtml(source);
    document.body.appendChild(root);
    const hook = renderHook(({ open }) => useMermaid({ current: root }, 'key', open), {
        initialProps: { open: onOpen },
    });
    const container = root.querySelector('.mermaid-container') as HTMLElement;
    await waitFor(() => expect(container.getAttribute('data-mermaid-ready')).toBe('1'));
    return Object.assign(container, { rerenderOpen: (open: ((source: string) => void) | null) => hook.rerender({ open }) });
}

function openButton(container: HTMLElement): HTMLButtonElement {
    return container.querySelector('.task-mermaid-open-panel') as HTMLButtonElement;
}

function svgOf(container: HTMLElement): SVGSVGElement {
    return container.querySelector('.task-mermaid-svg-wrapper svg') as SVGSVGElement;
}

function zoomLabel(container: HTMLElement): string {
    return container.querySelector('.task-mermaid-zoom-level')!.textContent!;
}

function click(container: HTMLElement, selector: string): void {
    (container.querySelector(selector) as HTMLElement).click();
}

describe('useMermaid', () => {
    beforeEach(() => {
        installFakeMermaid();
        viewportWidth = 0;
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
            return this.classList.contains('task-mermaid-viewport') ? viewportWidth : 0;
        });
    });

    afterEach(() => {
        cleanup();
        document.body.innerHTML = '';
        delete (globalThis as any).mermaid;
        vi.restoreAllMocks();
    });

    describe('getMermaidNaturalSize', () => {
        it('reads the size from the viewBox even when width is 100%', () => {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('width', '100%');
            svg.setAttribute('viewBox', '-8 -8 640.5 320');
            expect(getMermaidNaturalSize(svg)).toEqual({ width: 640.5, height: 320 });
        });

        it('falls back to absolute width/height attributes', () => {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('width', '400');
            svg.setAttribute('height', '200');
            expect(getMermaidNaturalSize(svg)).toEqual({ width: 400, height: 200 });
        });

        it('returns null when no usable size exists', () => {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('width', '100%');
            expect(getMermaidNaturalSize(svg)).toBeNull();
        });
    });

    describe('getMermaidFitScale', () => {
        it('shrinks wide diagrams to the viewport minus padding', () => {
            expect(getMermaidFitScale(1200, 632)).toBe(0.5);
        });

        it('never enlarges small diagrams', () => {
            expect(getMermaidFitScale(200, 1000)).toBe(1);
        });

        it('returns 1 when the viewport has no width yet', () => {
            expect(getMermaidFitScale(1200, 0)).toBe(1);
        });
    });

    it('renders width="100%" diagrams at their natural size, not the 300px fallback', async () => {
        viewportWidth = 2000;
        const container = await renderDiagram();
        const svg = svgOf(container);

        expect(svg.getAttribute('width')).toBeNull();
        expect(svg.style.maxWidth).toBe('none');
        expect(svg.style.width).toBe(`${NATURAL_WIDTH}px`);
        expect(svg.style.height).toBe(`${NATURAL_HEIGHT}px`);
        expect(zoomLabel(container)).toBe('100%');
    });

    it('fits a wide diagram to the viewport width on first render', async () => {
        viewportWidth = 632;
        const container = await renderDiagram();

        expect(svgOf(container).style.width).toBe('600px');
        expect(svgOf(container).style.height).toBe('300px');
        expect(zoomLabel(container)).toBe('50%');
    });

    it('zooms by resizing the SVG so the layout grows instead of clipping', async () => {
        viewportWidth = 632;
        const container = await renderDiagram();
        const wrapper = container.querySelector('.task-mermaid-svg-wrapper') as HTMLElement;

        click(container, '.task-mermaid-zoom-in');

        expect(svgOf(container).style.height).toBe('450px');
        expect(zoomLabel(container)).toBe('75%');
        expect(wrapper.style.transform).toBe('');
    });

    it('switches between actual size and fit to width', async () => {
        viewportWidth = 632;
        const container = await renderDiagram();

        click(container, '.task-mermaid-zoom-actual');
        expect(svgOf(container).style.width).toBe(`${NATURAL_WIDTH}px`);
        expect(zoomLabel(container)).toBe('100%');

        click(container, '.task-mermaid-zoom-fit');
        expect(svgOf(container).style.width).toBe('600px');
        expect(zoomLabel(container)).toBe('50%');
    });

    it('opens full screen, refits to the larger viewport, and closes on Escape', async () => {
        viewportWidth = 632;
        const container = await renderDiagram();

        viewportWidth = 1232;
        click(container, '.task-mermaid-fullscreen-toggle');
        expect(container.classList.contains('task-mermaid-fullscreen')).toBe(true);
        expect(svgOf(container).style.width).toBe(`${NATURAL_WIDTH}px`);

        viewportWidth = 632;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
        expect(container.classList.contains('task-mermaid-fullscreen')).toBe(false);
        expect(zoomLabel(container)).toBe('50%');
    });

    it('exits full screen from the toolbar button', async () => {
        viewportWidth = 632;
        const container = await renderDiagram();

        click(container, '.task-mermaid-fullscreen-toggle');
        click(container, '.task-mermaid-fullscreen-toggle');
        expect(container.classList.contains('task-mermaid-fullscreen')).toBe(false);
    });

    it('hides "Open in panel" when no handler is given', async () => {
        const container = await renderDiagram();
        expect(openButton(container).hidden).toBe(true);
    });

    it('opens the diagram source through the handler and follows handler changes', async () => {
        const first = vi.fn();
        const container = await renderDiagram(first);
        expect(openButton(container).hidden).toBe(false);

        click(container, '.task-mermaid-open-panel');
        expect(first).toHaveBeenCalledWith(SOURCE);

        const second = vi.fn();
        container.rerenderOpen(second);
        click(container, '.task-mermaid-open-panel');
        expect(second).toHaveBeenCalledWith(SOURCE);
        expect(first).toHaveBeenCalledTimes(1);

        container.rerenderOpen(null);
        expect(openButton(container).hidden).toBe(true);
    });

    it('offers to run the code of a diagram that has some, and only of that one', async () => {
        const plain = await renderDiagram();
        const withCode = await renderDiagram(null, 'flowchart LR\n  click A call go()');
        await waitFor(() => expect(withCode.querySelector('[data-testid="run-code-button"]')).toBeTruthy());
        expect(plain.querySelector('[data-testid="run-code"]')).toBeNull();
    });

    it('sets a diagram up once when two passes overlap', async () => {
        const root = document.createElement('div');
        root.innerHTML = containerHtml('flowchart LR\n  click A call go()');
        document.body.appendChild(root);
        const hook = renderHook(({ key }) => useMermaid({ current: root }, key), { initialProps: { key: 1 } });
        hook.rerender({ key: 2 });
        await waitFor(() => expect(root.querySelector('[data-testid="run-code-button"]')).toBeTruthy());
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(root.querySelectorAll('[data-testid="run-code"]')).toHaveLength(1);
        const source = root.querySelector('.task-mermaid-source-view') as HTMLElement;
        (root.querySelector('.task-mermaid-toggle') as HTMLElement).click();
        expect(source.style.display).toBe('');
    });
});
