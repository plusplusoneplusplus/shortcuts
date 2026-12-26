/** CommitTooltip — hover tooltip for commit rows in the left panel. */

import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '../../../ui';
import { copyText } from '../../../utils/format';
import type { GitCommitItem } from './CommitList';
import type { FixupEntry, FixupGroupTarget } from '../fixup-utils';
import { locale, tr } from '../../../../i18n';
import { Tr } from '../../../../i18n/Tr';

export interface CommitTooltipProps {
    commit: GitCommitItem;
    anchorRect: DOMRect | null;
    onMouseEnter?: () => void;
    onMouseLeave?: () => void;
    /** If this commit is a fixup, its entry from the fixup group map. */
    fixupEntry?: FixupEntry;
    /** If this commit is a fixup target, its group info. */
    targetGroup?: FixupGroupTarget;
    /** Group color resolved for the current theme. */
    groupColor?: string;
}

export function CommitTooltip({ commit, anchorRect, onMouseEnter, onMouseLeave, fixupEntry, targetGroup, groupColor }: CommitTooltipProps) {
    const [copied, setCopied] = useState(false);
    const tooltipRef = useRef<HTMLDivElement>(null);
    const [position, setPosition] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

    useEffect(() => {
        if (!anchorRect || !tooltipRef.current) return;
        const tooltip = tooltipRef.current;
        const rect = tooltip.getBoundingClientRect();
        const viewportH = window.innerHeight;

        let top = anchorRect.top;
        const left = anchorRect.right + 8;

        // Flip above if overflowing bottom
        if (top + rect.height > viewportH) {
            top = Math.max(8, anchorRect.top - rect.height - 4);
        }

        // Guard against right-side overflow
        const viewportW = window.innerWidth;
        const finalLeft = Math.max(8, Math.min(left, viewportW - rect.width - 8));

        setPosition({ top, left: finalLeft });
    }, [anchorRect]);

    const handleCopyHash = (e: React.MouseEvent) => {
        e.stopPropagation();
        void copyText(commit.hash).then(ok => {
            if (!ok) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        });
    };

    const formattedDate = (() => {
        try { return new Date(commit.date).toLocaleString(locale); } catch { return commit.date; }
    })();

    return createPortal(
        <div
            ref={tooltipRef}
            className="fixed z-[10003] w-[480px] max-w-[calc(100vw-32px)] max-h-[300px] overflow-y-auto bg-white dark:bg-raised-dark border border-line dark:border-line-dark-strong rounded-lg shadow-lg p-3 select-text cursor-text"
            style={{ top: position.top, left: position.left }}
            data-testid="commit-tooltip"
            onMouseEnter={onMouseEnter}
            onMouseLeave={onMouseLeave}
            // A portal is outside the peek panel's DOM; keep its controls from
            // triggering the panel's document-level outside-click dismissal.
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
        >
            {/* Full subject */}
            <div className="text-xs font-semibold text-ink dark:text-ink-dark mb-2 break-words" data-testid="tooltip-subject">
                {commit.subject}
            </div>

            <div className="flex flex-col gap-1 text-[11px] text-ink-soft dark:text-ink-dark-faint mb-2" data-testid="tooltip-metadata">
                <div><Tr k="git.authorAuthor" vars={{ author: commit.author }} tags={{ b: <strong className="text-ink dark:text-ink-dark" /> }} />{commit.authorEmail && <span className="ml-1 text-ink-soft dark:text-ink-dark-faint">&lt;{commit.authorEmail}&gt;</span>}</div>
                <div>{tr('git.dateFormattedDate', { formattedDate })}</div>
                <div className="flex items-center gap-1">
                    {tr('git.hash')}{' '}<span className="font-mono text-accent dark:text-accent-dark">{commit.hash.substring(0, 8)}</span>
                    <Button variant="secondary" size="sm" onClick={handleCopyHash} data-testid="tooltip-copy-hash-btn">
                        {copied ? tr('common.copiedExclaim') : tr('common.copy')}
                    </Button>
                </div>
                {commit.parentHashes.length > 0 && (
                    <div>{tr('git.parentsValue', { value: commit.parentHashes.map(p => p.substring(0, 7)).join(', ') })}</div>
                )}
            </div>

            {/* Fixup relationship info */}
            {fixupEntry && (
                <div
                    className="flex items-center gap-1.5 text-[11px] mb-2 px-2 py-1 rounded"
                    style={{ backgroundColor: groupColor ? `${groupColor}18` : undefined, color: groupColor }}
                    data-testid="tooltip-fixup-info"
                >
                    <span className="font-bold">{fixupEntry.pillLabel}</span>
                    <span><Tr k="git.forValueDisplaySubject" vars={{ value: fixupEntry.targetHash.substring(0, 7), displaySubject: fixupEntry.displaySubject }} tags={{ span: <span className="font-mono" /> }} /></span>
                </div>
            )}
            {targetGroup && (
                <div
                    className="flex items-center gap-1.5 text-[11px] mb-2 px-2 py-1 rounded"
                    style={{ backgroundColor: groupColor ? `${groupColor}18` : undefined, color: groupColor }}
                    data-testid="tooltip-fixup-target-info"
                >
                    <span className="font-bold">{tr('git.countFix', { count: targetGroup.fixupHashes.length })}</span>
                    <span>{tr('git.fixupsValue', { value: targetGroup.fixupHashes.map(h => h.substring(0, 7)).join(', ') })}</span>
                </div>
            )}

            {/* Body / description */}
            {commit.body && (
                <div className="border-t border-line dark:border-line-dark pt-2 mt-1" data-testid="tooltip-body">
                    <pre className="text-[11px] text-ink dark:text-ink-dark whitespace-pre-wrap font-sans leading-relaxed m-0 max-h-[120px] overflow-y-auto">{commit.body}</pre>
                </div>
            )}
        </div>,
        document.body,
    );
}
