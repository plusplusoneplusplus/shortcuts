/**
 * Connected PR banner above the conversation in ChatDetail, shared by classic,
 * Projects and popout views. Renders nothing without visible associated PRs.
 * Detection, status, actions, dismiss and folding share the existing PR hooks.
 * Authored-only PRs dismiss locally; other dismissals also delete the binding.
 */
import React, { useCallback, useRef, useState } from 'react';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import { getWorkspaceIdFromSelectionId } from '../../../repos/cloneIdentity';
import { ComposerPrChip } from './ComposerPrChip';
import { ComposerPrFoldRow } from './ComposerPrFoldRow';
import { partitionComposerPrChips, summarizeFoldedPrChips } from './composerPrChipFold';
import { usePrChatStatusItems, type UsePrChatStatusItemsOptions } from './usePrChatStatusItems';
import type { PrStatusCardItem } from './PrStatusCard';
import { normalizeChatMode, type ChatMode } from '../../../repos/modeConfig';
import { prReads } from '../../../api/pullRequests';

export interface ChatComposerPrChipsProps extends UsePrChatStatusItemsOptions {
    /** Actual conversation mode, independent of any pinned Sentinel origin. */
    mode?: ChatMode;
    /**
     * The conversation's process id — the target of the CI auto-fix action
     * (AC-05). Omit to leave the auto-fix controls disabled with a tooltip.
     */
    processId?: string | null;
}

export function ChatComposerPrChips(options: ChatComposerPrChipsProps) {
    const { processId, mode, ...statusOptions } = options;
    const hidden = normalizeChatMode(mode) === 'sentinel';
    // Keep detection, bindings and loaded state alive; only banner polling stops.
    const { items, retry, refresh, refreshingKeys } = usePrChatStatusItems({ ...statusOptions, pollingEnabled: !hidden });
    const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
    const [foldOpen, setFoldOpen] = useState(false);

    // Read the current items from a ref so `dismiss` stays referentially stable
    // (it is passed to every chip) while still seeing the latest association set.
    const itemsRef = useRef(items);
    itemsRef.current = items;

    const dismiss = useCallback((key: string) => {
        setDismissed(prev => {
            const next = new Set(prev);
            next.add(key);
            return next;
        });
        // Drop the persisted binding too — hiding it only for the session would
        // let a wrongly-attached PR return on the next load.
        const item = itemsRef.current.find(candidate => candidate.key === key);
        const workspaceId = statusOptions.workspaceId;
        if (!item?.originId || !item.prId || !workspaceId) return;
        // An authored-only chip has no binding of its own — the PR's single
        // binding row belongs to the chat that opened it. Deleting it here would
        // unbind that chat, so this dismiss is session-local.
        if (item.sources && item.sources.every(source => source === 'authored')) return;
        // Best-effort and fully non-blocking: the chip is already hidden, so a
        // transport error (or a client without the route) must not surface here.
        try {
            void prReads(getCocClientForWorkspace(workspaceId))
                .deleteChatBindingForOrigin(item.originId, item.prId, { workspaceId: getWorkspaceIdFromSelectionId(item.repoId ?? workspaceId) })
                ?.catch(() => {});
        } catch {
            /* ignore */
        }
    }, [statusOptions.workspaceId]);

    const visible = items.filter(item => !dismissed.has(item.key));
    const { head, folded } = partitionComposerPrChips(visible);
    if (hidden || (head.length === 0 && folded.length === 0)) return null;

    const autoFix = {
        workspaceId: statusOptions.workspaceId,
        processId: processId ?? undefined,
    };

    const renderChip = (item: PrStatusCardItem) => (
        <ComposerPrChip
            key={item.key}
            item={item}
            onDismiss={dismiss}
            onRetry={retry}
            onRefresh={refresh}
            refreshing={refreshingKeys.has(item.key)}
            autoFix={autoFix}
        />
    );

    return (
        <div className="composer-pr-container min-w-0 shrink-0 max-h-[35%] overflow-y-auto" role="region" aria-label="Pull requests" data-testid="composer-pr-chips">
            {head.map(renderChip)}
            {folded.length > 0 && (
                <>
                    <ComposerPrFoldRow
                        summary={summarizeFoldedPrChips(folded)}
                        open={foldOpen}
                        onToggle={() => setFoldOpen(prev => !prev)}
                    />
                    {foldOpen && folded.map(renderChip)}
                </>
            )}
        </div>
    );
}
