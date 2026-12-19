/**
 * Map between rendered Markdown (from `shared/markdown/renderMarkdown.ts`) and
 * the source text it came from, for inline review comments.
 *
 * The renderer stamps each top-level block with `data-line-start` /
 * `data-line-end`, and code blocks number their lines (`.code-line[data-line]`).
 * Inside a block that spans several source lines, the line and column of a
 * point are recovered by matching the rendered text around it against the
 * source lines (letters and digits only, so Markdown markers do not matter).
 *
 * Comment highlights are applied to the DOM after render: the comment's
 * `selectedText` is searched in the blocks covering its lines and wrapped in
 * `span.commented-text[data-comment-id]`. When the text is gone (the document
 * changed), the first covering block is marked `commented-block` instead so the
 * comment stays visible and clickable.
 */

export interface SourcePosition {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
}

export interface CommentMark {
    id: string;
    selection: SourcePosition;
    status: 'open' | 'resolved';
    /** The rendered text the comment was made on. */
    selectedText?: string;
}

type Edge = 'start' | 'end';

function normalize(text: string): string {
    return text.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
}

function isWordChar(ch: string): boolean {
    return /[\p{L}\p{N}]/u.test(ch);
}

function lineAttr(element: Element, name: string): number | null {
    const value = Number(element.getAttribute(name));
    return Number.isInteger(value) && value > 0 ? value : null;
}

/** The top-level stamped block holding `node`, if any. */
function blockOf(root: HTMLElement, node: Node): HTMLElement | null {
    let current: Node | null = node;
    while (current && current.parentNode !== root) current = current.parentNode;
    return current instanceof HTMLElement && current.hasAttribute('data-line-start') ? current : null;
}

function textBetween(block: Element, from: { node: Node; offset: number } | null, to: { node: Node; offset: number } | null): string {
    const range = block.ownerDocument.createRange();
    range.selectNodeContents(block);
    if (from) range.setStart(from.node, from.offset);
    if (to) range.setEnd(to.node, to.offset);
    return range.toString();
}

/** Column (1-based) in `line` where text starting with `probe` begins. */
function startColumnOf(line: string, probe: string): number | null {
    if (!probe) return null;
    for (let i = 0; i < line.length; i++) {
        if (!isWordChar(line[i])) continue;
        if (normalize(line.slice(i)).startsWith(probe)) return i + 1;
    }
    return null;
}

/** Exclusive end column (1-based) in `line` where text ending with `probe` ends. */
function endColumnOf(line: string, probe: string): number | null {
    if (!probe) return null;
    for (let j = line.length; j > 0; j--) {
        if (!isWordChar(line[j - 1])) continue;
        if (normalize(line.slice(0, j)).endsWith(probe)) return j + 1;
    }
    return null;
}

function locatePoint(
    root: HTMLElement,
    lines: string[],
    node: Node,
    offset: number,
    edge: Edge,
): { line: number; column: number } | null {
    const block = blockOf(root, node);
    if (!block) return null;
    const blockStart = lineAttr(block, 'data-line-start')!;
    const blockEnd = lineAttr(block, 'data-line-end') ?? blockStart;

    // Code blocks number their own lines: source line = fence line + code line.
    const element = node instanceof Element ? node : node.parentElement;
    const codeLine = element?.closest('.code-line[data-line]');
    let line: number;
    if (codeLine && block.contains(codeLine)) {
        line = Math.min(blockEnd, blockStart + (lineAttr(codeLine, 'data-line') ?? 1));
        const gutter = codeLine.querySelector('.line-number');
        const inGutter = !!gutter && gutter.contains(node);
        const before = inGutter ? '' : textBetween(codeLine, null, { node, offset });
        return { line, column: Math.max(0, before.length - (inGutter ? 0 : gutter?.textContent?.length ?? 0)) + 1 };
    }

    const before = textBetween(block, null, { node, offset });
    const after = textBetween(block, { node, offset }, null);
    // Rendered blocks keep the source's soft line breaks; markup adds leading ones.
    const guess = Math.min(blockEnd, blockStart + (before.replace(/^\s+/, '').match(/\n/g)?.length ?? 0));
    const probe = edge === 'start'
        ? normalize(after.split('\n')[0]).slice(0, 16)
        : normalize(before.split('\n').pop() ?? '').slice(-16);
    line = guess;
    if (probe.length >= 3) {
        let best: number | null = null;
        for (let n = blockStart; n <= blockEnd; n++) {
            if (!normalize(lines[n - 1] ?? '').includes(probe)) continue;
            if (best === null || Math.abs(n - guess) < Math.abs(best - guess)) best = n;
        }
        if (best !== null) line = best;
    }
    const raw = lines[line - 1] ?? '';
    const column = edge === 'start'
        ? startColumnOf(raw, probe) ?? 1
        : endColumnOf(raw, probe) ?? raw.length + 1;
    return { line, column };
}

/** A range boundary set on the root itself (e.g. triple-click) moved into the adjacent block. */
function edgePoint(root: HTMLElement, node: Node, offset: number, edge: Edge): { node: Node; offset: number } | null {
    if (node !== root) return { node, offset };
    const child = root.childNodes[edge === 'start' ? offset : offset - 1];
    if (!child) return null;
    return edge === 'start' ? { node: child, offset: 0 } : { node: child, offset: child.childNodes.length };
}

/**
 * Source line/column (1-based; end column exclusive) of a selection in a
 * rendered document, or null when it is not inside a stamped block.
 */
export function selectionToSource(source: string, root: HTMLElement, range: Range): SourcePosition | null {
    if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null;
    const lines = source.replace(/\r\n/g, '\n').split('\n');
    const startPoint = edgePoint(root, range.startContainer, range.startOffset, 'start');
    let endPoint = edgePoint(root, range.endContainer, range.endOffset, 'end');
    if (!startPoint || !endPoint) return null;
    // A triple-click selection ends at the very start of the next block.
    const endBlock = blockOf(root, endPoint.node);
    const previous = endBlock?.previousElementSibling;
    if (endBlock && previous && endBlock !== blockOf(root, startPoint.node)
        && textBetween(endBlock, null, endPoint).trim() === '') {
        endPoint = { node: previous, offset: previous.childNodes.length };
    }
    const start = locatePoint(root, lines, startPoint.node, startPoint.offset, 'start');
    const end = locatePoint(root, lines, endPoint.node, endPoint.offset, 'end');
    if (!start || !end) return null;
    if (end.line < start.line || (end.line === start.line && end.column < start.column)) {
        return { startLine: start.line, startColumn: start.column, endLine: start.line, endColumn: start.column };
    }
    return { startLine: start.line, startColumn: start.column, endLine: end.line, endColumn: end.column };
}

/** Rendered UI around content (gutters, code headers, buttons) that is never commented text. */
const CHROME = '.line-number, .code-block-header, button';

/** Text nodes of `blocks` with whitespace-collapsed search text and an index map back to them. */
function searchable(blocks: Element[]): { text: string; at: { node: Text; offset: number }[] } {
    let text = '';
    const at: { node: Text; offset: number }[] = [];
    let lastSpace = true;
    for (const block of blocks) {
        const walker = block.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
            if (node.parentElement?.closest(CHROME)) continue;
            const value = node.data;
            for (let i = 0; i < value.length; i++) {
                const space = /\s/.test(value[i]);
                if (space && lastSpace) continue;
                text += space ? ' ' : value[i];
                at.push({ node, offset: i });
                lastSpace = space;
            }
        }
        if (!lastSpace && at.length > 0) { text += " "; at.push(at[at.length - 1]); lastSpace = true; }
    }
    return { text, at };
}

function wrapRange(range: Range, mark: Pick<CommentMark, 'id' | 'status'>): HTMLElement[] {
    const doc = range.startContainer.ownerDocument!;
    const nodes: Text[] = [];
    const walker = doc.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
    if (range.commonAncestorContainer.nodeType === Node.TEXT_NODE) nodes.push(range.commonAncestorContainer as Text);
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        if (range.intersectsNode(node)) nodes.push(node);
    }
    const spans: HTMLElement[] = [];
    for (const node of nodes) {
        const from = node === range.startContainer ? range.startOffset : 0;
        const to = node === range.endContainer ? range.endOffset : node.data.length;
        if (to <= from || !node.data.slice(from, to).trim()) continue;
        // Never wrap inside a mermaid diagram or KaTeX output, which re-render.
        if (node.parentElement?.closest('.mermaid-container, .katex')) continue;
        let target = node;
        if (to < target.data.length) target.splitText(to);
        if (from > 0) target = target.splitText(from);
        const span = doc.createElement('span');
        span.className = mark.status === 'resolved' ? 'commented-text resolved' : 'commented-text';
        span.setAttribute('data-comment-id', mark.id);
        target.parentNode!.insertBefore(span, target);
        span.appendChild(target);
        spans.push(span);
    }
    return spans;
}

/** Undo {@link wrapRange}: put the wrapped text back where it was. */
function unwrap(spans: HTMLElement[]): void {
    for (const span of spans) {
        const parent = span.parentNode;
        if (!parent) continue;
        while (span.firstChild) parent.insertBefore(span.firstChild, span);
        parent.removeChild(span);
        parent.normalize();
    }
}

function blocksFor(root: HTMLElement, selection: SourcePosition): HTMLElement[] {
    return Array.from(root.children).filter((el): el is HTMLElement => {
        const start = lineAttr(el, 'data-line-start');
        const end = lineAttr(el, 'data-line-end') ?? start;
        return start !== null && end !== null && start <= selection.endLine && end >= selection.startLine;
    });
}

/**
 * Highlight each comment in a rendered document. Returns a cleanup that
 * restores the DOM, so it can run again when comments change.
 */
export function applyCommentMarks(root: HTMLElement, source: string, marks: CommentMark[]): () => void {
    const added: HTMLElement[] = [];
    const markedBlocks: HTMLElement[] = [];
    for (const mark of marks) {
        const blocks = blocksFor(root, mark.selection);
        if (blocks.length === 0) continue;
        const needle = (mark.selectedText ?? '').replace(/\s+/g, ' ').trim();
        let wrapped: HTMLElement[] = [];
        if (needle) {
            const { text, at } = searchable(blocks);
            const hits: number[] = [];
            for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) hits.push(i);
            // Several hits: keep the one that starts on the comment's own line.
            const lines = source.replace(/\r\n/g, '\n').split('\n');
            const pick = hits.find(i => locatePoint(root, lines, at[i].node, at[i].offset, 'start')?.line === mark.selection.startLine) ?? hits[0];
            if (pick !== undefined) {
                const first = at[pick];
                const last = at[pick + needle.length - 1];
                const range = root.ownerDocument.createRange();
                range.setStart(first.node, first.offset);
                range.setEnd(last.node, last.offset + 1);
                wrapped = wrapRange(range, mark);
            }
        }
        if (wrapped.length > 0) {
            added.push(...wrapped);
        } else if (!blocks[0].hasAttribute('data-comment-id')) {
            blocks[0].classList.add('commented-block');
            if (mark.status === 'resolved') blocks[0].classList.add('resolved');
            blocks[0].setAttribute('data-comment-id', mark.id);
            markedBlocks.push(blocks[0]);
        }
    }
    return () => {
        unwrap(added);
        for (const block of markedBlocks) {
            block.classList.remove('commented-block', 'resolved');
            block.removeAttribute('data-comment-id');
        }
    };
}

/**
 * Highlight comments by the text they quote alone, for rendered documents
 * without source line stamps (artifact previews): the first match of each
 * quote in `root` is wrapped like {@link applyCommentMarks}. Quotes not found
 * (or empty: whole-document comments) mark nothing. Returns the cleanup.
 */
export function markQuotedText(root: HTMLElement, marks: Array<Pick<CommentMark, 'id' | 'status'> & { selectedText: string }>): () => void {
    const added: HTMLElement[] = [];
    for (const mark of marks) {
        const needle = mark.selectedText.replace(/\s+/g, ' ').trim();
        if (!needle) continue;
        // Re-read each time: an earlier wrap split the text nodes.
        const { text, at } = searchable([root]);
        const hit = text.indexOf(needle);
        if (hit < 0) continue;
        const range = root.ownerDocument.createRange();
        range.setStart(at[hit].node, at[hit].offset);
        const last = at[hit + needle.length - 1];
        range.setEnd(last.node, last.offset + 1);
        added.push(...wrapRange(range, mark));
    }
    return () => unwrap(added);
}
