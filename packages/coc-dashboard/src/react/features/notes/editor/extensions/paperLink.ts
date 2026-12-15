/**
 * paperLink — classify whether a link href qualifies for PDF link decoration
 * (paper-link-embed, AC-01, pure).
 *
 * A link mark in a note gets YouTube-style PDF affordances (Open inline /
 * Popout / New tab) when its href is a URL whose path ends in `.pdf`.
 *
 * YouTube and map URLs are explicitly excluded so a pathological
 * `.pdf`-suffixed video/map URL never gets double-decorated.
 *
 * Pure — no I/O, no DOM. Safe to import anywhere and unit-test in isolation.
 */

import { isPdfUrl, isYouTubeUrl, isEmbeddableMapUrl } from '@plusplusoneplusplus/tiptap-embeds/urls';
import type { PaperLinkInfo as BasePaperLinkInfo } from '@plusplusoneplusplus/tiptap-embeds/paper';

/** How a paper link should be rendered by the inline/popout viewers. */
export type PaperLinkKind = 'pdf';

export interface PaperLinkInfo extends BasePaperLinkInfo {
    /** Always `'pdf'`: a direct link to a PDF document. */
    kind: PaperLinkKind;
    /**
     * The original href exactly as authored; also what **New tab** opens.
     */
    href: string;
}

/**
 * Classify a link href for paper decoration. Returns the descriptor when the
 * href qualifies, or `null` when it does not (including YouTube / map / plain
 * links and non-string input).
 */
export function classifyPaperLink(href: unknown): PaperLinkInfo | null {
    if (typeof href !== 'string') return null;
    const trimmed = href.trim();
    if (!trimmed) return null;

    // YouTube and maps own their own decorations — never treat them as papers.
    if (isYouTubeUrl(trimmed) || isEmbeddableMapUrl(trimmed)) return null;

    if (isPdfUrl(trimmed)) return { kind: 'pdf', href: trimmed };

    return null;
}

/** Cheap boolean gate over {@link classifyPaperLink}. */
export function isPaperLinkHref(href: unknown): boolean {
    return classifyPaperLink(href) !== null;
}
