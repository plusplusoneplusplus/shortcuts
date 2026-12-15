/**
 * Expected localStorage value for a resizable panel of `px` within a reference
 * size (window width/height or measured row). Mirrors useResizablePanel's
 * fraction format.
 */
export function panelFraction(px: number, reference: number): string {
    return String(Math.round((px / reference) * 1e5) / 1e5);
}
