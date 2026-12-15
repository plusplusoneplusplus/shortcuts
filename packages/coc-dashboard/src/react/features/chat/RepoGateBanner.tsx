/**
 * RepoGateBanner: banner shown while a repo's queue is held (for example, waiting on a PR to merge).
 */

import { Button } from '../../ui';
import type { QueueRepoGate } from '@plusplusoneplusplus/coc-shared/coc';

export function RepoGateBanner({
    gate,
    onRelease,
    releasing,
}: {
    gate: QueueRepoGate;
    onRelease?: () => void;
    releasing?: boolean;
}) {
    const label = gate.prNumber !== undefined
        ? `Holding for PR #${gate.prNumber} to merge`
        : gate.reason
            ? `Holding this repo's queue: ${gate.reason}`
            : 'Holding this repo queue for the implementation PR';
    return (
        <div
            className="rounded bg-blue-500/10 text-blue-700 dark:text-blue-300 px-3 py-1.5 text-xs flex items-center gap-2"
            data-testid="repo-pr-gate-banner"
        >
            <span className="flex-1">
                {gate.prUrl ? (
                    <a href={gate.prUrl} target="_blank" rel="noopener noreferrer" className="font-semibold underline">
                        {label}
                    </a>
                ) : label}
            </span>
            {onRelease && (
                <Button
                    variant="ghost"
                    size="sm"
                    disabled={releasing}
                    onClick={onRelease}
                    data-testid="repo-pr-gate-release-btn"
                >
                    Release
                </Button>
            )}
        </div>
    );
}
