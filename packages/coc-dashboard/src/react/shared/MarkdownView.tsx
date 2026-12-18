/**
 * MarkdownView — renders pre-rendered HTML and triggers hljs highlighting.
 * Replaces markdown-renderer.ts pattern for React usage.
 *
 * When `sectionMarkdown` is provided and there are H2/H3 headings, a single
 * copy button is placed on the first heading to copy the entire article.
 *
 * Tables with ≥ 5 rows and ≥ 2 columns are progressively upgraded to
 * interactive TanStack Table instances with sort, filter, pagination, and
 * numeric aggregation (sum/avg). The original static table is hidden but
 * kept in the DOM for snapshot copy and accessibility fallback.
 *
 * With `tableWrapToggle`, interactive tables wrap cell text by default and get
 * a per-table "Wrap text" toggle (static tables already wrap via
 * `.markdown-body`). The set of tables the user unwrapped lives here, keyed by
 * table id, because every `html` change — each streaming chunk included —
 * remounts the table portals.
 *
 * Generic canvas placeholders (`.md-canvas-embed`) resolve their persisted type
 * before rendering through React portals. Legacy Excalidraw placeholders retain
 * their dedicated preview path.
 */

import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { CopySectionBtn } from '../ui/CopySectionBtn';
import { useCodeBlockActions } from '../hooks/ui/useCodeBlockActions';
import { useMermaid } from '../hooks/ui/useMermaid';
import { useUnifiedPanelHostForChat } from '../features/repo-detail/unified-right-panel/unifiedPanelHost';
import { openUnifiedMermaidTab } from '../features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { useSvgFences } from './svg/useSvgFences';
import { extractTablesFromHtml, type ExtractedTable } from './extractTablesFromHtml';
import { InteractiveTable } from './InteractiveTable';
import { CanvasEmbed } from './CanvasEmbed';
import { useChatRenderContext } from '../features/chat/conversation/ChatRenderContext';
import { ExcalidrawPreview } from './ExcalidrawPreview';
import { mountHtmlEmbeds } from './htmlEmbedMount';
import { mountMapEmbeds } from './mapEmbedMount';
import { SHOW_EXCALIDRAW_DIAGRAMS } from '../featureFlags';
import { ImageLightbox } from '../ui/ImageLightbox';
import { useInlineImageLightbox } from './useInlineImageLightbox';
import { useLinkChips } from './link-chips/LinkChips';

export interface MarkdownSectionData {
    heading: string;
    level: number;
    body: string;
}

export interface MarkdownViewProps {
    html: string;
    /** Per-section markdown slices — when present, a copy button is shown on the first heading. */
    sectionMarkdown?: MarkdownSectionData[];
    /** Full article markdown — when provided, the copy button copies this instead of joining sections. */
    fullMarkdown?: string;
    /** When true, section copy buttons are hidden (e.g. during streaming). */
    hideSectionCopy?: boolean;
    /** Wrap interactive tables by default, with a per-table "Wrap text" toggle. Opt-in for AI response surfaces. */
    tableWrapToggle?: boolean;
}

interface ExcalidrawPortal {
    mountEl: HTMLElement;
    workspaceId: string;
    canvasId: string;
    key: string;
}

interface CanvasPortal {
    mountEl: HTMLElement;
    workspaceId: string;
    canvasId: string;
    reference?: string;
    key: string;
}

function getProcessDeepLinkHash(href: string | null): string | null {
    if (!href?.startsWith('#/')) return null;

    const parts = href.slice(2).split('/');
    const root = parts[0];
    if ((root === 'process' || root === 'session' || root === 'processes') && parts[1]) {
        return href;
    }

    return null;
}

export function MarkdownView({ html, sectionMarkdown, fullMarkdown, hideSectionCopy, tableWrapToggle = false }: MarkdownViewProps) {
    const { wsId, chatId, conversationMode, conversationOwnerKey } = useChatRenderContext();
    // HTML updates replace portal targets. Keep explicit choices in the transcript
    // owner, never in a global canvas cache or shared across repeated references.
    const expansionChoices = React.useMemo(() => new Map<string, boolean>(), [conversationOwnerKey, wsId, chatId]);
    const disclosureState = (workspaceId: string, canvasId: string, occurrence: string) => {
        const key = JSON.stringify([workspaceId, chatId, canvasId, occurrence]);
        return { expanded: expansionChoices.get(key), onChange: (expanded: boolean) => { expansionChoices.set(key, expanded); } };
    };
    const containerRef = useRef<HTMLDivElement>(null);
    const [headingPortals, setHeadingPortals] = React.useState<
        { element: HTMLElement; markdown: string; key: string }[]
    >([]);
    const [tablePortals, setTablePortals] = React.useState<
        { mountEl: HTMLElement; table: ExtractedTable; key: string }[]
    >([]);
    const [unwrappedTables, setUnwrappedTables] = React.useState<ReadonlySet<string>>(() => new Set());
    const [canvasPortals, setCanvasPortals] = React.useState<CanvasPortal[]>([]);
    const [excalidrawPortals, setExcalidrawPortals] = React.useState<ExcalidrawPortal[]>([]);
    const { lightboxSrc, openFromTarget, closeLightbox } = useInlineImageLightbox();

    useCodeBlockActions(containerRef, [html, conversationOwnerKey, wsId, chatId]);
    // A chat diagram can open in the right panel only when that panel shows this chat.
    const panelHost = useUnifiedPanelHostForChat(chatId);
    const openMermaidInPanel = React.useMemo(
        () => panelHost === null ? null : (source: string) => {
            openUnifiedMermaidTab(panelHost.workspaceId, source, {
                ownerWorkspaceId: wsId ?? panelHost.workspaceId,
                chatId: panelHost.chatId,
            });
        },
        [panelHost, wsId],
    );
    useMermaid(containerRef, html, openMermaidInPanel);
    useSvgFences(containerRef, html);
    // Chat and PR links get a state icon and a hover card.
    const linkChips = useLinkChips(containerRef, html);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        const handleClick = (event: MouseEvent) => {
            if (!(event.target instanceof Element)) return;

            // An inline conversation image opens the lightbox. This takes
            // precedence over a wrapping link so a linked image zooms in place
            // rather than navigating away.
            if (openFromTarget(event.target)) {
                event.preventDefault();
                return;
            }

            const link = event.target.closest('a[href]');
            if (!link || !container.contains(link)) return;

            const targetHash = getProcessDeepLinkHash(link.getAttribute('href'));
            if (!targetHash) return;

            event.preventDefault();
            if (window.location.hash === targetHash) return;

            window.location.hash = targetHash;
        };

        container.addEventListener('click', handleClick);
        return () => container.removeEventListener('click', handleClick);
    }, [openFromTarget]);

    useEffect(() => {
        // Highlight code blocks NOT already rendered by renderCodeBlock.
        // renderCodeBlock applies hljs.highlight() at render time and wraps lines in
        // .code-line spans with .line-number gutters. Calling hljs.highlightElement()
        // on those blocks would replace the innerHTML and destroy that structure —
        // since the markup carries no newlines, the block collapses onto one line
        // with the gutter numbers baked into the code text.
        const hljs = (window as any).hljs;
        if (hljs && containerRef.current) {
            containerRef.current.querySelectorAll('pre code').forEach((block: Element) => {
                if (block.querySelector('.code-line')) return;
                hljs.highlightElement(block);
            });
        }
        if (!hideSectionCopy) {
            mountHtmlEmbeds(containerRef.current);
            mountMapEmbeds(containerRef.current);
        }
    }, [html, hideSectionCopy]);

    // Build a single portal on the first H2/H3 heading to copy the full article.
    useEffect(() => {
        if (!containerRef.current || !sectionMarkdown || sectionMarkdown.length === 0 || hideSectionCopy) {
            setHeadingPortals([]);
            return;
        }

        const headings = containerRef.current.querySelectorAll('h2, h3');
        if (headings.length === 0) {
            setHeadingPortals([]);
            return;
        }

        const sectionsWithHeading = sectionMarkdown.filter(s => s.level > 0);
        const fullText = fullMarkdown ?? sectionsWithHeading
            .map(s => s.heading + (s.body ? '\n' + s.body : ''))
            .join('\n\n');

        const firstEl = headings[0] as HTMLElement;
        firstEl.style.position = 'relative';
        firstEl.classList.add('group/section');

        setHeadingPortals([{ element: firstEl, markdown: fullText, key: 'article-copy' }]);
    }, [html, sectionMarkdown, fullMarkdown, hideSectionCopy]);

    // Upgrade eligible static tables to interactive TanStack Table instances.
    useEffect(() => {
        if (!containerRef.current || hideSectionCopy) {
            setTablePortals([]);
            return;
        }

        const extracted = extractTablesFromHtml(containerRef.current);
        if (extracted.length === 0) {
            setTablePortals([]);
            return;
        }

        const portals: typeof tablePortals = [];
        for (let i = 0; i < extracted.length; i++) {
            const ex = extracted[i];
            const tableId = ex.containerEl.getAttribute('data-table-id') ?? String(i);

            // Check if we already inserted a mount node (re-render guard)
            const existingMount = ex.containerEl.parentElement?.querySelector(
                `.interactive-table-mount[data-for-table="${tableId}"]`,
            );
            if (existingMount) {
                portals.push({ mountEl: existingMount as HTMLElement, table: ex, key: tableId });
                continue;
            }

            // Create a mount node before the container and hide the original
            const mountEl = document.createElement('div');
            mountEl.className = 'interactive-table-mount';
            mountEl.setAttribute('data-for-table', tableId);
            ex.containerEl.parentElement?.insertBefore(mountEl, ex.containerEl);
            ex.containerEl.style.display = 'none';

            portals.push({ mountEl, table: ex, key: tableId });
        }

        setTablePortals(portals);

        // Cleanup: restore original tables when effect re-runs
        return () => {
            for (const { mountEl, table } of portals) {
                table.containerEl.style.display = '';
                mountEl.remove();
            }
        };
    }, [html, hideSectionCopy]);

    // Resolve generic canvas references by their persisted type. This keeps an
    // extension canvas from being forced through the Excalidraw renderer.
    useEffect(() => {
        if (!containerRef.current || hideSectionCopy) {
            setCanvasPortals([]);
            return;
        }

        const placeholders = Array.from(
            containerRef.current.querySelectorAll<HTMLElement>('.md-canvas-embed'),
        );
        if (placeholders.length === 0) {
            setCanvasPortals([]);
            return;
        }

        const portals: CanvasPortal[] = [];
        for (let i = 0; i < placeholders.length; i++) {
            const el = placeholders[i];
            const wsId = el.dataset.wsId;
            const canvasId = el.dataset.canvasId;
            const reference = el.dataset.canvasReference;
            if (!wsId || !canvasId) continue;

            const embedKey = `canvas-${wsId}-${canvasId}-${i}`;

            // Re-render guard
            const existingMount = el.querySelector('.canvas-embed-mount');
            if (existingMount) {
                portals.push({
                    mountEl: existingMount as HTMLElement,
                    workspaceId: wsId,
                    canvasId,
                    reference,
                    key: embedKey,
                });
                continue;
            }

            const mountEl = document.createElement('div');
            mountEl.className = 'canvas-embed-mount';
            el.appendChild(mountEl);

            portals.push({ mountEl, workspaceId: wsId, canvasId, reference, key: embedKey });
        }

        setCanvasPortals(portals);

        return () => {
            for (const { mountEl } of portals) {
                mountEl.remove();
            }
        };
    }, [html, hideSectionCopy]);

    // Legacy excalidraw:// placeholders predate the generic canvas renderer.
    // Keep their existing behavior for historical, pre-rendered message HTML.
    useEffect(() => {
        if (!SHOW_EXCALIDRAW_DIAGRAMS || !containerRef.current || hideSectionCopy) {
            setExcalidrawPortals([]);
            return;
        }

        const placeholders = Array.from(
            containerRef.current.querySelectorAll<HTMLElement>('.md-excalidraw-embed'),
        );
        if (placeholders.length === 0) {
            setExcalidrawPortals([]);
            return;
        }

        const portals: ExcalidrawPortal[] = [];
        for (let i = 0; i < placeholders.length; i++) {
            const el = placeholders[i];
            const wsId = el.dataset.wsId;
            const canvasId = el.dataset.canvasId;
            if (!wsId || !canvasId) continue;

            const embedKey = `excalidraw-${wsId}-${canvasId}-${i}`;
            const existingMount = el.querySelector('.excalidraw-preview-mount');
            if (existingMount) {
                portals.push({ mountEl: existingMount as HTMLElement, workspaceId: wsId, canvasId, key: embedKey });
                continue;
            }

            const mountEl = document.createElement('div');
            mountEl.className = 'excalidraw-preview-mount';
            el.appendChild(mountEl);
            portals.push({ mountEl, workspaceId: wsId, canvasId, key: embedKey });
        }

        setExcalidrawPortals(portals);
        return () => {
            for (const { mountEl } of portals) {
                mountEl.remove();
            }
        };
    }, [html, hideSectionCopy]);

    return (
        <>
            <div
                ref={containerRef}
                className="markdown-body md-document text-sm text-[#1e1e1e] dark:text-[#cccccc]"
                dangerouslySetInnerHTML={{ __html: html }}
            />
            {headingPortals.map(p =>
                createPortal(
                    <CopySectionBtn key={p.key} sectionMarkdown={p.markdown} />,
                    p.element
                )
            )}
            {tablePortals.map(({ mountEl, table, key }) =>
                createPortal(
                    <InteractiveTable
                        key={key}
                        tableKey={key}
                        {...table.data}
                        {...(tableWrapToggle ? {
                            wrapText: !unwrappedTables.has(key),
                            onWrapTextChange: (wrap: boolean) => setUnwrappedTables(prev => {
                                const next = new Set(prev);
                                if (wrap) next.delete(key);
                                else next.add(key);
                                return next;
                            }),
                        } : {})}
                    />,
                    mountEl
                )
            )}
            {canvasPortals.map(({ mountEl, workspaceId, canvasId, reference, key }) =>
                createPortal(
                    <CanvasEmbed
                        key={key}
                        workspaceId={workspaceId}
                        canvasId={canvasId}
                        reference={reference}
                        disclosureState={disclosureState(workspaceId, canvasId, key)}
                    />,
                    mountEl
                )
            )}
            {excalidrawPortals.map(({ mountEl, workspaceId, canvasId, key }) =>
                createPortal(
                    conversationMode === 'sentinel' ? <CanvasEmbed
                        key={key}
                        workspaceId={workspaceId}
                        canvasId={canvasId}
                        disclosureState={disclosureState(workspaceId, canvasId, key)}
                    /> : <ExcalidrawPreview
                        key={key}
                        workspaceId={workspaceId}
                        canvasId={canvasId}
                    />,
                    mountEl
                )
            )}
            {linkChips}
            <ImageLightbox src={lightboxSrc} onClose={closeLightbox} />
        </>
    );
}
