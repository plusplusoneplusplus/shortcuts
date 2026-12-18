/**
 * A small first-page preview of an artifact, drawn in the browser from its
 * own content: a page as a scaled-down sandboxed frame, a document as its
 * first rendered lines, an SVG as an image, code as its first lines. A PNG,
 * JPEG, GIF or WebP image shows a small copy of itself, cropped from the top
 * (see imageThumbnail). Other kinds (drawings) show their icon. The content
 * loads only once the thumbnail is on screen and is cached per artifact revision.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getCocClientFor } from '../../api/cocClient';
import { canvasTypeOf, getCanvas } from '../canvas/canvasRecords';
import { withArtifactCsp } from '../canvas/HtmlArtifactView';
import { renderMarkdown } from '../../../shared/markdown/renderMarkdown';
import type { ThreadArtifact } from './ThreadList';
import { clearImageThumbnailCache, copyWidthFor, loadImageThumbnail } from './imageThumbnail';

/** The page width a thumbnail lays out at before it is scaled down. */
const PAGE_WIDTH = 640;
/** Only the start of an artifact can show, so only that much is rendered. */
const MAX_CHARS = 6000;
const FALLBACK_FILL_WIDTH = 196;

interface Loaded { kind: string; content: string }

/** How long content of an artifact with no known revision stays cached. */
const UNVERSIONED_TTL_MS = 60_000;

const cache = new Map<string, Promise<Loaded>>();

function cacheKey(a: ThreadArtifact, workspaceId: string): string {
    return `${a.source?.baseUrl ?? ''}|${workspaceId}|${a.id}|${a.revision ?? ''}`;
}

/** Loads (once per revision) the kind and the start of an artifact's content. */
export function loadThumbnailContent(a: ThreadArtifact, workspaceId: string): Promise<Loaded> {
    const key = cacheKey(a, workspaceId);
    let hit = cache.get(key);
    if (!hit) {
        hit = getCanvas(getCocClientFor(a.source?.baseUrl), workspaceId, a.id)
            .then(doc => ({ kind: a.kind || canvasTypeOf(doc), content: (doc.content ?? '').slice(0, MAX_CHARS) }));
        hit.catch(() => cache.delete(key));
        cache.set(key, hit);
        // Without a revision (a sandbox's artifacts) a change can't be seen, so the entry expires.
        if (a.revision === undefined) setTimeout(() => cache.delete(key), UNVERSIONED_TTL_MS);
    }
    return hit;
}

export function clearThumbnailCacheForTests(): void {
    cache.clear();
    clearImageThumbnailCache();
}

/** True once the element has been on screen (at once where IntersectionObserver is missing). */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
    const [seen, setSeen] = useState(() => typeof IntersectionObserver === 'undefined');
    useEffect(() => {
        if (seen || !ref.current) return;
        const io = new IntersectionObserver(entries => {
            if (entries.some(e => e.isIntersecting)) { setSeen(true); io.disconnect(); }
        }, { rootMargin: '200px' });
        io.observe(ref.current);
        return () => io.disconnect();
    }, [seen, ref]);
    return seen;
}

/** The element's width in px, live (0 until measured); used by tiles that fill their card. */
function useWidth(ref: React.RefObject<HTMLElement | null>, enabled: boolean): number {
    const [width, setWidth] = useState(0);
    useLayoutEffect(() => {
        const el = ref.current;
        if (!enabled || !el) return;
        const read = () => setWidth(Math.round(el.getBoundingClientRect().width));
        read();
        if (typeof ResizeObserver === 'undefined') return;
        const ro = new ResizeObserver(read);
        ro.observe(el);
        return () => ro.disconnect();
    }, [ref, enabled]);
    return width;
}

const isSvg = (kind: string, content: string) => kind === 'svg' || /^\s*<svg[\s>]/i.test(content);

/** Whether a thumbnail can draw this content (else it keeps its icon). */
function hasPreview({ kind, content }: Loaded): boolean {
    return !!content && (kind === 'html' || kind === 'markdown' || kind === 'code' || isSvg(kind, content));
}

function ThumbnailBody({ kind, content, scale }: Loaded & { scale: number }) {
    const markdown = useMemo(() => kind === 'markdown' ? renderMarkdown(content, { stripFrontmatter: true }) : '', [kind, content]);
    const page = { width: PAGE_WIDTH, transform: `scale(${scale})`, transformOrigin: '0 0' } as const;
    if (kind === 'html') {
        return <iframe title="" aria-hidden="true" tabIndex={-1} sandbox="allow-scripts" srcDoc={withArtifactCsp(content)}
            data-testid="artifact-thumbnail-page" className="pointer-events-none border-0 bg-white"
            style={{ ...page, height: PAGE_WIDTH * 0.75 }} />;
    }
    if (kind === 'markdown') {
        return <div data-testid="artifact-thumbnail-doc" className="markdown-body pointer-events-none select-none p-6 text-[14px] text-[#1e1e1e]"
            style={page} dangerouslySetInnerHTML={{ __html: markdown }} />;
    }
    if (isSvg(kind, content)) {
        return <img alt="" data-testid="artifact-thumbnail-svg" className="h-full w-full object-contain"
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`} />;
    }
    if (kind === 'code') {
        return <pre data-testid="artifact-thumbnail-code" className="m-0 overflow-hidden whitespace-pre p-1.5 font-mono text-[8px] leading-[1.35] text-[#555] dark:text-[#bbb]">
            {content.split('\n').slice(0, 14).join('\n')}
        </pre>;
    }
    return null;
}

export interface ArtifactThumbnailProps {
    artifact: ThreadArtifact;
    /** The workspace the artifact is stored in when it names no source of its own. */
    workspaceId?: string;
    /** Pixels, or 'fill' to take the card's full width (documents and pages scale to it). */
    width: number | 'fill';
    height: number;
    /** Shown while loading and for kinds with no preview. */
    fallback: React.ReactNode;
}

export function ArtifactThumbnail({ artifact, workspaceId, width, height, fallback }: ArtifactThumbnailProps) {
    const ref = useRef<HTMLDivElement>(null);
    const seen = useSeen(ref);
    const fill = width === 'fill';
    const measured = useWidth(ref, fill);
    // Where nothing can be measured (no layout), a fill tile assumes a card's usual width.
    const tileWidth = fill ? measured || FALLBACK_FILL_WIDTH : width;
    const ws = artifact.source?.workspaceId ?? workspaceId ?? '';
    const [loaded, setLoaded] = useState<Loaded | null>(null);
    const [image, setImage] = useState<string | null>(null);
    const isImage = artifact.kind === 'image';
    useEffect(() => {
        if (!seen || !ws) return;
        let cancelled = false;
        setLoaded(null);
        setImage(null);
        if (isImage) {
            loadImageThumbnail(artifact, ws, tileWidth).then(src => { if (!cancelled) setImage(src); }, () => {});
            return () => { cancelled = true; };
        }
        loadThumbnailContent(artifact, ws).then(l => { if (!cancelled) setLoaded(l); }, () => {});
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [seen, ws, isImage, artifact.id, artifact.revision, artifact.source?.baseUrl, isImage ? copyWidthFor(tileWidth) : 0]);
    const body = image
        ? <img alt="" data-testid="artifact-thumbnail-image" className="h-full w-full object-cover object-top" src={image} />
        : loaded && hasPreview(loaded) ? <ThumbnailBody {...loaded} scale={tileWidth / PAGE_WIDTH} /> : null;
    return (
        <div ref={ref} aria-hidden="true" data-testid="artifact-thumbnail"
            className="relative flex-none overflow-hidden rounded-md border border-[#e0e0e0] bg-white dark:border-[#3c3c3c] dark:bg-[#1e1e1e]"
            style={{ width: fill ? '100%' : width, height }}>
            {body || <span className="flex h-full w-full items-center justify-center text-[#9a9a9a]">{fallback}</span>}
        </div>
    );
}
