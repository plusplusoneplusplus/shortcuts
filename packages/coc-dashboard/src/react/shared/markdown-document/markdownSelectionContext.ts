/**
 * Raw-file line range (1-based, inclusive) a selection in a rendered Markdown
 * preview covers, or null when the range is not inside `root`.
 *
 * The shared renderer stamps each top-level block with the raw-file lines it
 * spans (`data-line-start` / `data-line-end`), so a selection covers the lines
 * from its first block's start to its last block's end.
 */
export function markdownPreviewSelectionLines(rawContent: string, root: HTMLElement, range: Range): { start: number; end: number } | null {
    if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null;
    const lastLine = rawContent.split('\n').length;
    const startBlock = topLevelBlock(root, range.startContainer, range.startOffset, 'start');
    let endBlock = topLevelBlock(root, range.endContainer, range.endOffset, 'end');
    if (!startBlock || !endBlock) return null;
    // A paragraph/triple-click selection ends at the very start of the next block.
    if (endBlock !== startBlock && isAtBlockStart(endBlock, range)) endBlock = endBlock.previousElementSibling ?? endBlock;
    let start = blockLine(startBlock, 'start', lastLine);
    let end = Math.max(start, blockLine(endBlock, 'end', lastLine));
    // Narrow a multi-line block (a soft-wrapped paragraph) to the source lines
    // holding the first and last selected lines of text, when they can be found.
    const raw = rawContent.replace(/\r\n/g, '\n').split('\n');
    const selected = range.toString().split('\n').map(normalize).filter(Boolean);
    if (selected.length > 0) {
        const first = findLine(raw, start, end, selected[0], 'first');
        if (first !== null) start = first;
        const last = findLine(raw, start, end, selected[selected.length - 1], 'last');
        if (last !== null) end = last;
    }
    return { start, end: Math.max(start, end) };
}

/** Letters and digits only, so rendered text matches its Markdown source. */
function normalize(text: string): string {
    return text.replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();
}

function findLine(raw: string[], start: number, end: number, needle: string, which: 'first' | 'last'): number | null {
    const probe = which === 'first' ? needle.slice(0, 24) : needle.slice(-24);
    // Too little text to tell lines apart: keep the whole block.
    if (probe.length < 4) return null;
    const hits: number[] = [];
    for (let n = start; n <= end && n <= raw.length; n++) {
        if (normalize(raw[n - 1]).includes(probe)) hits.push(n);
    }
    return hits.length === 1 ? hits[0] : null;
}

function topLevelBlock(root: HTMLElement, container: Node, offset: number, edge: 'start' | 'end'): Element | null {
    let node: Node | null = container === root
        ? root.childNodes[edge === 'start' ? offset : offset - 1] ?? null
        : container;
    while (node && node.parentNode !== root) node = node.parentNode;
    // Whitespace text between blocks belongs to the block on the selection's inner side.
    while (node && !(node instanceof Element)) node = edge === 'start' ? node.nextSibling : node.previousSibling;
    return node;
}

function isAtBlockStart(block: Element, range: Range): boolean {
    if (!block.contains(range.endContainer)) return false;
    const before = block.ownerDocument.createRange();
    before.setStart(block, 0);
    before.setEnd(range.endContainer, range.endOffset);
    return before.toString() === '';
}

function lineAttr(element: Element, edge: 'start' | 'end'): number | null {
    const line = Number(element.getAttribute(edge === 'start' ? 'data-line-start' : 'data-line-end'));
    return Number.isInteger(line) && line > 0 ? line : null;
}

function blockLine(block: Element, edge: 'start' | 'end', lastLine: number): number {
    const own = lineAttr(block, edge);
    if (own !== null) return own;
    // Not a stamped block (e.g. stray whitespace wrapper): use the nearest neighbour.
    for (let node = edge === 'start' ? block.nextElementSibling : block.previousElementSibling; node;
        node = edge === 'start' ? node.nextElementSibling : node.previousElementSibling) {
        const line = lineAttr(node, edge);
        if (line !== null) return line;
    }
    return edge === 'start' ? 1 : lastLine;
}
