/**
 * A chat's references (its plan file plus pinned created files) as card rows,
 * listed in the chat header's Artifacts menu, plus the fixed-popover placement
 * that menu uses.
 */
import { toForwardSlashes } from '@plusplusoneplusplus/coc-core/platform/path-utils';
import { cn } from './cn';

const DESKTOP_PANEL_GAP = 7;
const DESKTOP_VIEWPORT_MARGIN = 12;

export interface PopoverPlacement {
    top: number;
    left: number;
}

/** Right-align a fixed popover under its trigger, clamped inside the viewport. */
export function computePopoverPlacement(
    triggerRect: Pick<DOMRect, 'bottom' | 'right'>,
    panelWidth: number,
    viewportWidth: number,
    margin = DESKTOP_VIEWPORT_MARGIN,
    gap = DESKTOP_PANEL_GAP,
): PopoverPlacement {
    const maxLeft = Math.max(margin, viewportWidth - panelWidth - margin);
    const left = Math.min(Math.max(triggerRect.right - panelWidth, margin), maxLeft);
    return {
        top: triggerRect.bottom + gap,
        left,
    };
}

/** Normalize a file path for dedup comparison: forward slashes, lowercased. */
export function normalizeRefPath(p: string): string {
    return p.replace(/\\/g, '/').toLowerCase();
}

/**
 * Return the subset of `files` that are not duplicates of `planPath` or each
 * other.  Comparison is case-insensitive with separator normalization.
 */
export function deduplicateReferenceFiles(
    planPath: string | undefined,
    files: { filePath: string }[] | undefined,
): { filePath: string }[] {
    const normPlan = planPath ? normalizeRefPath(planPath) : '';
    const seen = new Set<string>(normPlan ? [normPlan] : []);
    return (files ?? []).filter(f => {
        const n = normalizeRefPath(f.filePath);
        if (seen.has(n)) return false;
        seen.add(n);
        return true;
    });
}

/** Extract a short uppercase label from the file extension (e.g. "MD", "JSON"). */
function getRefIconLabel(filePath: string): string {
    const normalized = toForwardSlashes(filePath);
    const fileName = normalized.split('/').pop() ?? normalized;
    const dotIdx = fileName.lastIndexOf('.');
    if (dotIdx === -1 || dotIdx === fileName.length - 1) return 'FILE';
    return fileName.slice(dotIdx + 1).toUpperCase().slice(0, 4);
}

/** Return the file extension including the leading dot (e.g. ".md"). */
function getRefExt(filePath: string): string {
    const normalized = toForwardSlashes(filePath);
    const fileName = normalized.split('/').pop() ?? normalized;
    const dotIdx = fileName.lastIndexOf('.');
    return dotIdx === -1 ? '' : fileName.slice(dotIdx);
}

/**
 * Renders a single reference row as a card. The outer span carries
 * `.file-path-link` + `data-full-path` so the global hover-preview /
 * click-to-open delegation in `file-path-preview.ts` resolves the entire
 * row as a single link target.
 *
 * Tailwind `!`-prefixed utilities override the legacy `.file-path-link`
 * defaults (color/decoration/padding/hover-bg) so the card chrome wins.
 */
function ReferenceItem({ filePath, kind }: { filePath: string; kind: 'plan' | 'pinned' }) {
    const normalized = toForwardSlashes(filePath);
    const fileName = normalized.split('/').pop() ?? normalized;
    const iconLabel = getRefIconLabel(filePath);
    const ext = getRefExt(filePath);

    return (
        <span
            className={cn(
                'file-path-link',
                '!p-2 !rounded !no-underline',
                'grid grid-cols-[22px_minmax(0,1fr)_auto] items-center gap-[9px] w-full',
                'hover:!bg-[#fafafa] dark:hover:!bg-[#2d2d2d]',
            )}
            data-full-path={normalized}
            title={normalized}
        >
            <span
                className={cn(
                    'inline-flex items-center justify-center w-[22px] h-[22px] rounded border',
                    'font-mono text-[10px] font-semibold',
                    kind === 'plan'
                        ? 'bg-[#eeecfc] border-[#cdc7f8] text-[#5b4bdb] dark:bg-[rgba(133,119,245,0.15)] dark:border-[rgba(133,119,245,0.4)] dark:text-[#8577f5]'
                        : 'bg-[#f5f5f4] border-[#e0e0e0] text-[#1e1e1e] dark:bg-[#2d2d2d] dark:border-[#3c3c3c] dark:text-[#cccccc]',
                )}
                aria-hidden="true"
            >
                {iconLabel}
            </span>
            <span className="min-w-0 flex flex-col">
                <span className="block text-xs font-semibold font-sans text-[#1e1e1e] dark:text-[#cccccc] truncate">
                    {fileName}
                </span>
                <span className="block mt-px text-[10.8px] font-mono text-[#6b7280] dark:text-[#9aa0a6] truncate">
                    {normalized}
                </span>
            </span>
            <span className="inline-flex items-center gap-1.5 justify-self-end font-mono text-[10.5px] text-[#6b7280] dark:text-[#9aa0a6]">
                <span
                    className={cn(
                        'inline-flex items-center px-1.5 py-px rounded-full font-medium text-[10px]',
                        kind === 'plan'
                            ? 'bg-[#eeecfc] text-[#5b4bdb] dark:bg-[rgba(133,119,245,0.15)] dark:text-[#8577f5]'
                            : 'bg-[#f5f5f4] text-[#6b7280] dark:bg-[#2d2d2d] dark:text-[#9aa0a6]',
                    )}
                >
                    {kind === 'plan' ? 'Plan' : 'Pinned'}
                </span>
                {ext}
            </span>
        </span>
    );
}

/**
 * Flat list of card-style reference rows. Exported so other surfaces
 * (e.g. ChatHeader's standalone mobile BottomSheet) can reuse the same
 * markup without bringing the dropdown chrome along.
 */
export function ReferenceList({ planPath, files }: { planPath?: string; files?: { filePath: string }[] }) {
    const uniqueFiles = deduplicateReferenceFiles(planPath, files);
    return (
        <>
            {planPath && <ReferenceItem filePath={planPath} kind="plan" />}
            {uniqueFiles.map((f, i) => (
                <ReferenceItem key={i} filePath={f.filePath} kind="pinned" />
            ))}
        </>
    );
}
