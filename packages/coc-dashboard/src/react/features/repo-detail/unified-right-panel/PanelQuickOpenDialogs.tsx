/** The panel's Quick Open and Exact Open dialogs. */

import { QuickOpen, type QuickOpenResult } from '../explorer/QuickOpen';
import { ExactOpen } from '../explorer/ExactOpen';
import type { UnifiedRightPanelProps } from './UnifiedRightPanel';
import type { PanelOwners } from './usePanelOwners';
import type { PanelQuickOpen } from './usePanelQuickOpen';

interface PanelQuickOpenDialogsProps extends
    Pick<UnifiedRightPanelProps, 'repoGroup'>,
    Pick<PanelOwners, 'targetRoutingRef'> {
    target: string;
    quickOpen: PanelQuickOpen;
}

export function PanelQuickOpenDialogs({
    repoGroup, target, targetRoutingRef,
    quickOpen: {
        quickOpenVisible, setQuickOpenVisible, paletteMode, exactOpenVisible, setExactOpenVisible, handleQuickOpenSelect, handlePanelFileSelect,
    },
}: PanelQuickOpenDialogsProps) {
    return (
        <>
            <QuickOpen
                scope={repoGroup
                    ? {
                        kind: 'repo-group',
                        groupId: repoGroup.id,
                        groupName: repoGroup.name,
                        liveRepoCount: repoGroup.liveRepoCount,
                        baseUrl: repoGroup.baseUrl,
                    }
                    : { kind: 'repo', workspaceId: target, routingRef: targetRoutingRef }}
                open={quickOpenVisible}
                mode={paletteMode}
                onClose={() => setQuickOpenVisible(false)}
                onFileSelect={handleQuickOpenSelect}
                onSymbolSelect={result => handleQuickOpenSelect(
                    {
                        path: result.path,
                        ...(result.workspaceId
                            ? { workspaceId: result.workspaceId, repoName: result.repoName ?? '' }
                            : {}),
                    } as QuickOpenResult,
                    { line: result.line, column: result.col },
                )}
            />
            <ExactOpen
                workspaceId={target}
                routingRef={targetRoutingRef}
                open={exactOpenVisible}
                onClose={() => setExactOpenVisible(false)}
                onFileSelect={handlePanelFileSelect}
            />
        </>
    );
}
