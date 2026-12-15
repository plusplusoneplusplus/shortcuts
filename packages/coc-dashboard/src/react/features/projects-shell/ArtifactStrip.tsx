/**
 * The Threads panel's Artifacts strip: the outputs a project's chats (or one
 * global chat) saved with write_artifact, as a row of cards like the Claude
 * app's. A card opens the artifact inside the panel.
 */

import { useEffect, useState } from 'react';
import { timestampMs } from '@bufbuild/protobuf/wkt';
import type { File } from '@plusplusoneplusplus/coc-api';
import { getSpaCocClient } from '../../api/cocClient';
import { artifactIdOf, listArtifactFiles } from '../canvas/canvasRecords';

export { artifactIdOf };

const KIND_LABEL: Record<string, string> = { markdown: 'Document', code: 'Code', svg: 'Image', excalidraw: 'Drawing', html: 'Page', image: 'Image' };

/** An artifact's format ("svg" for SVG code), from its file's document info. */
export function artifactKindOf(artifact: Pick<File, 'document'>): string {
    return artifact.document?.format ?? '';
}

export function artifactKindLabel(artifact: Pick<File, 'document'>): string {
    const kind = artifactKindOf(artifact);
    const language = artifact.document?.language;
    if (kind === 'code' && language && language !== 'svg') return language;
    return KIND_LABEL[kind] ?? kind;
}

/** When the artifact last changed, ISO, or '' when unknown. */
export function artifactUpdatedAt(artifact: Pick<File, 'updatedAt'>): string {
    return artifact.updatedAt ? new Date(timestampMs(artifact.updatedAt)).toISOString() : '';
}

/** Newest first. */
export function sortArtifacts(list: readonly File[]): File[] {
    const time = (a: File) => (a.updatedAt ? timestampMs(a.updatedAt) : 0);
    return [...list].sort((a, b) => time(b) - time(a));
}

/**
 * Artifacts of a workspace, or of one chat in it. `refreshKey` reloads the
 * list (the caller passes something that changes when its chats change).
 * Null while loading or when the server refuses (an older server).
 */
export function useArtifacts(workspaceId: string | null, processId: string | undefined, refreshKey: string): File[] | null {
    const [list, setList] = useState<File[] | null>(null);
    useEffect(() => {
        if (!workspaceId) { setList(null); return; }
        let cancelled = false;
        listArtifactFiles(getSpaCocClient(), workspaceId, processId)
            .then(items => { if (!cancelled) setList(sortArtifacts(items)); })
            .catch(() => { if (!cancelled) setList(null); });
        return () => { cancelled = true; };
    }, [workspaceId, processId, refreshKey]);
    return list;
}

export function ArtifactStrip({ artifacts, onOpen }: { artifacts: File[]; onOpen: (artifact: File) => void }) {
    if (artifacts.length === 0) return null;
    return (
        <div className="flex-none px-2 pb-1" data-testid="projects-panel-artifacts">
            <div className="px-2 pb-1 pt-1 text-[12px] text-[#616161] dark:text-[#a0a0a0]">Artifacts · {artifacts.length}</div>
            <div className="flex gap-2 overflow-x-auto pb-1">
                {artifacts.map(a => (
                    <button key={a.path} type="button" onClick={() => onOpen(a)} title={a.name} data-testid="projects-panel-artifact-card"
                        className="flex h-[72px] w-[128px] flex-none flex-col justify-between rounded-lg border border-[#e0e0e0] bg-white p-2 text-left hover:border-[#a0a0a0] dark:border-[#3c3c3c] dark:bg-[#252526]">
                        <span className="line-clamp-2 text-[12.5px] font-medium leading-tight text-[#1e1e1e] dark:text-[#e0e0e0]">{a.name || 'Untitled'}</span>
                        <span className="truncate text-[11px] text-[#8a8a8a]">{artifactKindLabel(a)}</span>
                    </button>
                ))}
            </div>
        </div>
    );
}
