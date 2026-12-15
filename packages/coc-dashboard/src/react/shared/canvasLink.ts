import type { CanvasType } from '@plusplusoneplusplus/coc-shared/coc';

/** Fired from a clicked `canvas://<id>` or `artifact://<id>` markdown link; `detail` is a `CanvasLink`. */
export const OPEN_CANVAS_REFERENCE_EVENT = 'coc-open-canvas-reference';

/** A parsed `canvas://<id>` or `artifact://<id>` marker. */
export interface CanvasLink {
    canvasId: string;
    /** Written as `artifact://`: the record opens on an Artifact page. */
    artifact: boolean;
}

/** Record types that are static Artifacts; the rest (Kusto, extensions) stay Canvas. */
const ARTIFACT_CANVAS_TYPES: ReadonlySet<string> = new Set<CanvasType>(['markdown', 'code', 'excalidraw', 'html', 'image']);

/** Whether a record of this type is a static Artifact rather than an interactive Canvas. */
export function isArtifactCanvasType(type: string | undefined): boolean {
    return type !== undefined && ARTIFACT_CANVAS_TYPES.has(type);
}

/** Matches either link scheme at the start of text; group 1 is the scheme, group 2 the id. */
export const CANVAS_LINK_PATTERN = /^(canvas|artifact):\/\/([a-z0-9][a-z0-9-]{0,127})/i;

/**
 * Parse a `canvas://<id>` or `artifact://<id>` reference marker. Both name the
 * same record id; the scheme only picks the page it opens on.
 *
 * Side-effect free on purpose: click handlers in widely imported modules
 * (`file-path-preview`, the Notes editor) use it without pulling in the chat
 * markdown renderer. Returns null if the marker doesn't match a valid id.
 */
export function parseCanvasLink(href: string): CanvasLink | null {
    const match = href.match(CANVAS_LINK_PATTERN);
    if (!match || match[0].length !== href.length) {
        return null;
    }
    return { canvasId: match[2], artifact: match[1].toLowerCase() === 'artifact' };
}
