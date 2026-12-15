/**
 * The Threads panel's Artifacts strip: the outputs a project's chats (or one
 * global chat) saved with write_artifact, as a row of cards like the Claude
 * app's. A card opens the artifact inside the panel.
 */

import { useEffect, useState } from 'react';
import type { ArtifactSummary } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClient } from '../../api/cocClient';
import { artifactsApi } from '../../api/canvases';

const KIND_LABEL: Record<string, string> = { markdown: 'Document', code: 'Code', svg: 'Image', excalidraw: 'Drawing', html: 'Page', image: 'Image' };

export function artifactKindLabel(artifact: Pick<ArtifactSummary, 'kind' | 'language'>): string {
    if (artifact.kind === 'code' && artifact.language && artifact.language !== 'svg') return artifact.language;
    return KIND_LABEL[artifact.kind] ?? artifact.kind;
}

/** Newest first. */
export function sortArtifacts(list: readonly ArtifactSummary[]): ArtifactSummary[] {
    const time = (a: ArtifactSummary) => { const t = Date.parse(a.updatedAt); return Number.isFinite(t) ? t : 0; };
    return [...list].sort((a, b) => time(b) - time(a));
}

/**
 * Artifacts of a workspace, or of one chat in it. `refreshKey` reloads the
 * list (the caller passes something that changes when its chats change).
 * Null while loading or when the server refuses (an older server).
 */
export function useArtifacts(workspaceId: string | null, processId: string | undefined, refreshKey: string): ArtifactSummary[] | null {
    const [list, setList] = useState<ArtifactSummary[] | null>(null);
    useEffect(() => {
        if (!workspaceId) { setList(null); return; }
        let cancelled = false;
        artifactsApi(getSpaCocClient()).list(workspaceId, processId ? { processId } : undefined)
            .then(items => { if (!cancelled) setList(sortArtifacts(items)); })
            .catch(() => { if (!cancelled) setList(null); });
        return () => { cancelled = true; };
    }, [workspaceId, processId, refreshKey]);
    return list;
}

export function ArtifactStrip({ artifacts, onOpen }: { artifacts: ArtifactSummary[]; onOpen: (artifact: ArtifactSummary) => void }) {
    if (artifacts.length === 0) return null;
    return (
        <div className="flex-none px-2 pb-1" data-testid="projects-panel-artifacts">
            <div className="px-2 pb-1 pt-1 text-[12px] text-[#616161] dark:text-[#a0a0a0]">Artifacts · {artifacts.length}</div>
            <div className="flex gap-2 overflow-x-auto pb-1">
                {artifacts.map(a => (
                    <button key={a.id} type="button" onClick={() => onOpen(a)} title={a.title} data-testid="projects-panel-artifact-card"
                        className="flex h-[72px] w-[128px] flex-none flex-col justify-between rounded-lg border border-[#e0e0e0] bg-white p-2 text-left hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:bg-[#252526]">
                        <span className="line-clamp-2 text-[12.5px] font-medium leading-tight text-[#1e1e1e] dark:text-[#e0e0e0]">{a.title || 'Untitled'}</span>
                        <span className="truncate text-[11px] text-[#8a8a8a]">{artifactKindLabel(a)}</span>
                    </button>
                ))}
            </div>
        </div>
    );
}
