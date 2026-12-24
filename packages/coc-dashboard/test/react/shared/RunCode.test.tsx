/** The "Run code" button: when it is offered, that nothing runs before the warning is confirmed, and the frame. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RunCode, mountRunCode, releaseRunCode } from '../../../src/react/shared/run-code/RunCode';
import { hasCode, runCodeFrameHtml } from '../../../src/react/shared/run-code/runCodeFrame';

const DIAGRAM = 'flowchart LR\n  A --> B\n  click A call alert("hi")';

beforeEach(() => document.documentElement.setAttribute('data-theme', 'light'));
afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
});

describe('hasCode', () => {
    it.each([
        DIAGRAM,
        'flowchart LR; A-->B; click A callback "Tip"',
        'classDiagram\n  class C\n  callback C "fn" "Tip"',
        'flowchart LR\n  click A href "javascript:alert(1)"',
        'gantt\n  click a1 call fn(1)',
    ])('finds the code in the diagram %j', source => expect(hasCode('mermaid', source)).toBe(true));

    it.each([
        'flowchart LR\n  A --> B',
        'flowchart LR\n  A[click here] --> B[callback]',
        'flowchart LR\n  click A href "https://example.com" _blank',
        'flowchart LR\n  click A "https://example.com" "Tip"',
        'sequenceDiagram\n  A->>B: click the button',
    ])('leaves the plain diagram %j alone', source => expect(hasCode('mermaid', source)).toBe(false));

    it.each([
        '<svg><script>go()</script></svg>',
        '<svg onload="go()"/>',
        '<svg><a href="javascript:go()"/></svg>',
    ])('finds the code in the SVG %j', source => expect(hasCode('svg', source)).toBe(true));

    it('leaves a plain SVG alone', () => {
        expect(hasCode('svg', '<svg><text>one = on two</text><circle r="1"/></svg>')).toBe(false);
    });
});

describe('RunCode', () => {
    function show(source = DIAGRAM) {
        const picture = document.createElement('div');
        document.body.appendChild(picture);
        const view = render(<RunCode kind="mermaid" source={source} picture={() => picture} />);
        return { picture, ...view };
    }

    it('shows nothing for a diagram without code', () => {
        show('flowchart LR\n  A --> B');
        expect(screen.queryByTestId('run-code')).toBeNull();
    });

    it('runs only after the warning is confirmed, and Enter does not confirm by default', () => {
        const { picture } = show();
        fireEvent.click(screen.getByTestId('run-code-button'));
        expect(screen.getByTestId('run-code-warning').textContent).toContain("can't read or change anything in CoC");
        expect(screen.queryByTestId('run-code-frame')).toBeNull();
        expect(document.activeElement).toBe(screen.getByTestId('run-code-cancel'));

        fireEvent.click(screen.getByTestId('run-code-confirm'));
        expect(screen.getByTestId('run-code-frame').getAttribute('sandbox')).toBe('allow-scripts');
        expect(picture.hidden).toBe(true);

        fireEvent.click(screen.getByTestId('run-code-stop'));
        expect(screen.queryByTestId('run-code-frame')).toBeNull();
        expect(picture.hidden).toBe(false);
    });

    it('runs nothing when the warning is cancelled', () => {
        show();
        fireEvent.click(screen.getByTestId('run-code-button'));
        fireEvent.click(screen.getByTestId('run-code-cancel'));
        expect(screen.queryByTestId('run-code-frame')).toBeNull();
        expect(screen.getByTestId('run-code-button')).toBeTruthy();
    });

    it('asks again when the text changes', () => {
        const { rerender, picture } = show();
        fireEvent.click(screen.getByTestId('run-code-button'));
        fireEvent.click(screen.getByTestId('run-code-confirm'));
        rerender(<RunCode kind="mermaid" source={`${DIAGRAM}\n  B --> C`} picture={() => picture} />);
        expect(screen.queryByTestId('run-code-frame')).toBeNull();
        expect(screen.getByTestId('run-code-button')).toBeTruthy();
        expect(picture.hidden).toBe(false);
    });

    it('goes in and out of markup React does not own', async () => {
        document.body.innerHTML = '<div id="box"><p>picture</p></div>';
        const box = document.getElementById('box') as HTMLElement;
        act(() => mountRunCode(box.querySelector('p') as HTMLElement, 'mermaid', DIAGRAM));
        await waitFor(() => expect(box.querySelector('[data-testid="run-code-button"]')).toBeTruthy());
        releaseRunCode();
        expect(box.querySelector('[data-testid="run-code-button"]')).toBeTruthy();
        const slot = box.lastElementChild as HTMLElement;
        box.innerHTML = '';
        releaseRunCode();
        await waitFor(() => expect(slot.innerHTML).toBe(''));
    });
});

describe('runCodeFrameHtml', () => {
    const options = { dark: false, failed: (message: string) => `Failed: ${message}` };

    it('keeps diagram text from closing the script it is in', () => {
        const html = runCodeFrameHtml('mermaid', 'flowchart LR\n  A["</script><b>"]', options);
        expect(html).not.toContain('</script><b>');
        expect(html).toContain('\\u003c/script>\\u003cb>');
    });

    it('sets a policy, ahead of the content, that blocks every request but the Mermaid script', () => {
        const html = runCodeFrameHtml('svg', '<svg><script>go()</script></svg>', options);
        const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html);
        expect(csp?.[1]).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:");
        expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<svg>'));
        expect(runCodeFrameHtml('mermaid', DIAGRAM, options)).toContain("'unsafe-inline' https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js;");
    });
});
