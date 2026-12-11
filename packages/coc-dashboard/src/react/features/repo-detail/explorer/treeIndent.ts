/** Left padding of a depth-0 row, before its twistie. */
export const TREE_BASE_INDENT_PX = 8;
/** Extra indent per nesting level (VS Code's default tree indent plus its twistie). */
export const TREE_DEPTH_INDENT_PX = 12;
/** Half the 16px twistie: guides run through the centre of the parent's chevron. */
const TWISTIE_CENTER_PX = 8;

export function getTreeNodePaddingLeft(depth: number): number {
    return TREE_BASE_INDENT_PX + depth * TREE_DEPTH_INDENT_PX;
}

/** Horizontal position of the indent guide for nesting `level` (0 = under a root folder). */
export function getTreeGuideLeft(level: number): number {
    return TREE_BASE_INDENT_PX + level * TREE_DEPTH_INDENT_PX + TWISTIE_CENTER_PX;
}
