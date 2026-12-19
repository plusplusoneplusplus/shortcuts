// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { renderMarkdown } from '../../../../src/shared/markdown/renderMarkdown';
import { applyCommentMarks, markQuotedText, selectionToSource, type CommentMark } from '../../../../src/react/shared/markdown-document/sourceAnchors';

const DOC = [
    '---',                                   // 1
    'name: plan',                            // 2
    '---',                                   // 3
    '# The **Plan**',                        // 4
    '',                                      // 5
    'First line of a paragraph with `code`.', // 6
    'Second line of that paragraph.',        // 7
    '',                                      // 8
    '- alpha item',                          // 9
    '- beta item',                           // 10
    '',                                      // 11
    '```ts',                                 // 12
    'const answer = 42;',                    // 13
    'console.log(answer);',                  // 14
    '```',                                   // 15
].join('\n');

let root: HTMLElement;
function mount(source = DOC): HTMLElement {
    root = document.createElement('div');
    root.innerHTML = renderMarkdown(source, { stripFrontmatter: true });
    document.body.appendChild(root);
    return root;
}
afterEach(() => root?.remove());

/** A range over the first occurrence of `text` in the rendered document (within one text node). */
function rangeOver(text: string): Range {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        const at = node.data.indexOf(text);
        if (at >= 0) {
            const range = document.createRange();
            range.setStart(node, at);
            range.setEnd(node, at + text.length);
            return range;
        }
    }
    throw new Error(`not rendered: ${text}`);
}

function spanning(from: string, to: string): Range {
    const range = document.createRange();
    const a = rangeOver(from);
    const b = rangeOver(to);
    range.setStart(a.startContainer, a.startOffset);
    range.setEnd(b.endContainer, b.endOffset);
    return range;
}

describe('selectionToSource', () => {
    it('maps a word in a heading to its source line and columns past the markers', () => {
        mount();
        expect(selectionToSource(DOC, root, rangeOver('Plan'))).toEqual({ startLine: 4, startColumn: 9, endLine: 4, endColumn: 13 });
    });

    it('picks the right source line inside a soft-wrapped paragraph', () => {
        mount();
        expect(selectionToSource(DOC, root, rangeOver('that paragraph'))).toEqual({ startLine: 7, startColumn: 16, endLine: 7, endColumn: 30 });
    });

    it('spans lines and blocks', () => {
        mount();
        expect(selectionToSource(DOC, root, spanning('Second line', 'beta'))).toEqual({ startLine: 7, startColumn: 1, endLine: 10, endColumn: 7 });
    });

    it('maps code lines through the code block numbering', () => {
        mount();
        expect(selectionToSource(DOC, root, rangeOver('answer = 42'))).toEqual({ startLine: 13, startColumn: 7, endLine: 13, endColumn: 18 });
    });

    it('treats a selection ending at the start of the next block as ending in the previous one', () => {
        mount();
        const range = rangeOver('Second line of that paragraph.');
        const list = root.querySelector('ul')!;
        range.setEnd(list.querySelector('li')!.firstChild!, 0);
        expect(selectionToSource(DOC, root, range)?.endLine).toBe(7);
    });

    it('returns null outside the document or for a collapsed range', () => {
        mount();
        const outside = document.createElement('p');
        outside.textContent = 'elsewhere';
        document.body.appendChild(outside);
        const range = document.createRange();
        range.selectNodeContents(outside);
        expect(selectionToSource(DOC, root, range)).toBeNull();
        outside.remove();
        const collapsed = rangeOver('alpha');
        collapsed.collapse(true);
        expect(selectionToSource(DOC, root, collapsed)).toBeNull();
    });
});

describe('applyCommentMarks', () => {
    const mark = (over: Partial<CommentMark>): CommentMark => ({
        id: 'c1', status: 'open', selectedText: 'that paragraph',
        selection: { startLine: 7, startColumn: 16, endLine: 7, endColumn: 30 }, ...over,
    });

    it('wraps the commented text and restores the DOM on cleanup', () => {
        mount();
        const before = root.innerHTML;
        const cleanup = applyCommentMarks(root, DOC, [mark({})]);
        const spans = root.querySelectorAll('span.commented-text[data-comment-id="c1"]');
        expect(Array.from(spans).map(s => s.textContent).join('')).toBe('that paragraph');
        cleanup();
        expect(root.querySelector('.commented-text')).toBeNull();
        expect(root.innerHTML).toBe(before);
    });

    it('marks text across inline formatting and blocks', () => {
        mount();
        applyCommentMarks(root, DOC, [mark({
            id: 'c2', selectedText: 'with code. Second',
            selection: { startLine: 6, startColumn: 26, endLine: 7, endColumn: 7 },
        })]);
        const spans = Array.from(root.querySelectorAll('[data-comment-id="c2"]'));
        expect(spans.length).toBeGreaterThan(1);
        expect(spans.map(s => s.textContent).join('').replace(/\s+/g, ' ')).toBe('with code. Second');
    });

    it('chooses the occurrence on the comment line when the text repeats', () => {
        mount();
        applyCommentMarks(root, DOC, [mark({ id: 'c3', selectedText: 'item', selection: { startLine: 10, startColumn: 8, endLine: 10, endColumn: 12 } })]);
        const span = root.querySelector('[data-comment-id="c3"]')!;
        expect(span.closest('li')?.textContent).toBe('beta item');
    });

    it('marks resolved comments and comments inside code', () => {
        mount();
        applyCommentMarks(root, DOC, [mark({ id: 'c4', status: 'resolved', selectedText: 'console.log', selection: { startLine: 14, startColumn: 1, endLine: 14, endColumn: 12 } })]);
        const span = root.querySelector('[data-comment-id="c4"]')!;
        expect(span.classList.contains('resolved')).toBe(true);
        expect(span.closest('.code-line')).not.toBeNull();
    });

    it('falls back to marking the block when the text changed, and undoes it', () => {
        mount();
        const cleanup = applyCommentMarks(root, DOC, [mark({ id: 'c5', selectedText: 'text that is gone' })]);
        const block = root.querySelector('p')!;
        expect(block.classList.contains('commented-block')).toBe(true);
        expect(block.getAttribute('data-comment-id')).toBe('c5');
        cleanup();
        expect(block.classList.contains('commented-block')).toBe(false);
        expect(block.hasAttribute('data-comment-id')).toBe(false);
    });

    it('ignores comments outside the document', () => {
        mount();
        applyCommentMarks(root, DOC, [mark({ selection: { startLine: 90, startColumn: 1, endLine: 91, endColumn: 1 } })]);
        expect(root.querySelector('[data-comment-id]')).toBeNull();
    });

    it('round-trips: a selection resolved to source re-marks the same text', () => {
        mount();
        const range = rangeOver('beta item');
        const selection = selectionToSource(DOC, root, range)!;
        applyCommentMarks(root, DOC, [mark({ id: 'c6', selection, selectedText: range.toString() })]);
        expect(root.querySelector('[data-comment-id="c6"]')?.textContent).toBe('beta item');
    });
});

describe('markQuotedText', () => {
    it('wraps the first match of each quote across inline markup and undoes it', () => {
        const el = mount('Some **bold words** and more\n\nAnother paragraph.');
        const before = el.innerHTML;
        const undo = markQuotedText(el, [
            { id: 'q1', selectedText: 'bold words and', status: 'open' },
            { id: 'q2', selectedText: 'Another  paragraph', status: 'resolved' },
            { id: 'q3', selectedText: '', status: 'open' },
            { id: 'q4', selectedText: 'not in the document', status: 'open' },
        ]);
        expect(Array.from(el.querySelectorAll('[data-comment-id="q1"]')).map(n => n.textContent).join('')).toBe('bold words and');
        const q2 = el.querySelector('[data-comment-id="q2"]')!;
        expect(q2.textContent).toBe('Another paragraph');
        expect(q2.className).toBe('commented-text resolved');
        expect(el.querySelector('[data-comment-id="q3"], [data-comment-id="q4"]')).toBeNull();
        undo();
        expect(el.innerHTML).toBe(before);
    });
});
