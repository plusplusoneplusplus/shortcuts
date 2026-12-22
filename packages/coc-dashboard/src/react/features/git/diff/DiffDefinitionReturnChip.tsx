/**
 * DiffDefinitionReturnChip — "← Back to <ref> · <file>" above an Explorer file tab that a diff's go to definition
 * opened.
 */

import { useEffect } from 'react';
import { clearDiffDefinitionReturn, returnToDiffDefinitionOrigin, useDiffDefinitionReturn } from './diffDefinitionReturn';
import { tr } from '../../../../i18n';

export interface DiffDefinitionReturnChipProps {
    scopeWorkspaceId: string;
    tabId: string;
}

export function DiffDefinitionReturnChip({ scopeWorkspaceId, tabId }: DiffDefinitionReturnChipProps) {
    const entry = useDiffDefinitionReturn(scopeWorkspaceId, tabId);
    // Closing the tab forgets its way back.
    useEffect(() => () => clearDiffDefinitionReturn(scopeWorkspaceId, tabId), [scopeWorkspaceId, tabId]);
    if (!entry) return null;
    return (
        <div className="flex flex-shrink-0 items-center px-2 py-1 border-b border-[#e0e0e0] dark:border-[#3c3c3c]">
            <button
                type="button"
                onClick={() => returnToDiffDefinitionOrigin(scopeWorkspaceId, tabId)}
                className="max-w-full truncate rounded border border-[#5b4bdb]/40 px-1.5 text-[10px] text-[#5b4bdb] dark:text-[#8577f5] hover:bg-[#5b4bdb]/10"
                title={tr('git.backToTheDiffWhereGo')}
                data-testid="diff-definition-return-chip"
            >
                {tr('git.backToLabel', { label: entry.label })}
            </button>
            {entry.currentCode && (
                <span
                    className="ml-2 flex-shrink-0 rounded border border-amber-500/50 bg-amber-100/95 px-1.5 text-[10px] font-medium text-amber-900 dark:bg-amber-950/95 dark:text-amber-200"
                    title={tr('git.theDefinitionCouldNotBeLocated')}
                    data-testid="diff-definition-current-code-label"
                >
                    {tr('git.currentCodeNotTheReviewedVersion')}
                </span>
            )}
        </div>
    );
}
