/**
 * Diagram text is untrusted: with the real mermaid library, a diagram drawn
 * through the loader the dashboard and the note editor share can't run code.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mermaid from 'mermaid';
import { applyMermaidTheme, ensureMermaid } from '@plusplusoneplusplus/tiptap-kit/mermaid';

const scope = globalThis as typeof globalThis & { mermaid?: unknown; diagramRan?: unknown };
const LINK = 'click A href "javascript:globalThis.diagramRan=1"';
const CALL = 'click A call eval("globalThis.diagramRan=1")';

async function drawAndClick(source: string): Promise<HTMLElement> {
    const pre = document.createElement('pre');
    pre.textContent = source;
    document.body.appendChild(pre);
    await mermaid.run({ nodes: [pre] });
    const node = pre.querySelector('.node');
    expect(node, 'the diagram is drawn').not.toBeNull();
    node!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return pre;
}

describe('mermaidLoader', () => {
    beforeAll(() => {
        // jsdom has no SVG layout.
        const box = { x: 0, y: 0, width: 40, height: 20 };
        Object.assign(SVGElement.prototype, { getBBox: () => box, getComputedTextLength: () => 40 });
    });

    beforeEach(async () => {
        vi.stubGlobal('matchMedia', () => ({ matches: false }));
        // A runtime something else loaded and loosened is tightened too.
        mermaid.initialize({ startOnLoad: false, securityLevel: 'loose' });
        scope.mermaid = mermaid;
        await ensureMermaid();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete scope.mermaid;
        delete scope.diagramRan;
        document.body.innerHTML = '';
        applyMermaidTheme();
    });

    it.each([
        ['a script link', `graph TD\nA[hi]\n${LINK}`],
        ['a call', `graph TD\nA[hi]\n${CALL}`],
        ['a directive that asks for loose', `%%{init: {"securityLevel": "loose", "secure": []}}%%\ngraph TD\nA[hi]\n${CALL}\n`],
        ['front matter that asks for loose', `---\nconfig:\n  securityLevel: loose\n  secure: []\n---\ngraph TD\nA[hi]\n${LINK}`],
        ['HTML in a label', 'graph TD\nA["<b onclick=globalThis.diagramRan=1>hi</b>"]'],
    ])('does not run code from %s', async (_name, source) => {
        const pre = await drawAndClick(source);
        expect(scope.diagramRan).toBeUndefined();
        expect(pre.innerHTML).not.toContain('javascript:');
        expect(pre.querySelector('[onclick]')).toBeNull();
        expect(mermaid.mermaidAPI.getConfig().securityLevel).toBe('strict');
    });

    it('stays strict after a theme change', () => {
        applyMermaidTheme();
        expect(mermaid.mermaidAPI.getConfig().securityLevel).toBe('strict');
    });
});
