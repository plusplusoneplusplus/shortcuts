/**
 * Git status decorations for the File Explorer, VS Code style: a coloured name and a status letter on changed files,
 * and a coloured dot on every folder that contains a change.
 *
 * The outermost repository root reported is taken as the workspace root, so changes inside nested repositories
 * (submodules) still land on the right rows.
 */

import { useEffect, useRef, useState } from 'react';
import type { GitWorkingTreeChange } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientForWorkspace, resolveCloneRoute } from '../../../repos/cloneRegistry';
import { normalizeStatus, STATUS_LABELS } from '../../git/diff/FileTree';
import { readWorkingTree } from '../../git/gitModels';
import { tr } from '../../../../i18n';

export type GitDecorationTone = 'conflict' | 'modified' | 'deleted' | 'added' | 'untracked' | 'renamed';

export interface GitFileDecoration {
    /** The letter VS Code shows at the row's end (M, U, A, D, R, !). */
    letter: string;
    tone: GitDecorationTone;
    /** Tooltip text, e.g. "Modified". */
    label: string;
}

export interface GitDecorations {
    files: ReadonlyMap<string, GitFileDecoration>;
    /** Folders containing at least one change, with the strongest tone below them. */
    folders: ReadonlyMap<string, GitDecorationTone>;
}

export const EMPTY_GIT_DECORATIONS: GitDecorations = { files: new Map(), folders: new Map() };

/** Higher wins when one path (or folder) carries several changes. */
const TONE_PRIORITY: Record<GitDecorationTone, number> = {
    conflict: 5, modified: 4, deleted: 3, renamed: 2, added: 2, untracked: 1,
};

/** Text colour classes per tone, VS Code's gitDecoration palette for light and dark. */
export const GIT_TONE_CLASSES: Record<GitDecorationTone, string> = {
    conflict: 'text-[#ad0707] dark:text-[#e4676b]',
    modified: 'text-[#895503] dark:text-[#e2c08d]',
    deleted: 'text-[#ad0707] dark:text-[#c74e39]',
    renamed: 'text-[#007100] dark:text-[#73c991]',
    added: 'text-[#587c0c] dark:text-[#81b88b]',
    untracked: 'text-[#007100] dark:text-[#73c991]',
};

function decorationFor(change: GitWorkingTreeChange): GitFileDecoration {
    const status = normalizeStatus(change.status);
    if (change.stage === 'untracked' || status === '?') return { letter: 'U', tone: 'untracked', label: tr('repoDetail.untracked') };
    switch (status) {
        case 'U': return { letter: '!', tone: 'conflict', label: tr('repoDetail.conflict') };
        case 'A': return { letter: 'A', tone: 'added', label: tr('repoDetail.added') };
        case 'D': return { letter: 'D', tone: 'deleted', label: tr('repoDetail.deleted') };
        case 'R': return { letter: 'R', tone: 'renamed', label: tr('repoDetail.renamed') };
        default: return { letter: 'M', tone: 'modified', label: STATUS_LABELS[status] ?? tr('repoDetail.modified') };
    }
}

function normalize(path: string): string {
    return path.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** Builds the per-file and per-folder decoration maps from a working-tree change list. */
export function buildGitDecorations(changes: readonly GitWorkingTreeChange[]): GitDecorations {
    if (changes.length === 0) return EMPTY_GIT_DECORATIONS;
    const roots = changes.map(change => normalize(change.repositoryRoot ?? '')).filter(Boolean);
    const base = roots.reduce<string | undefined>((shortest, root) =>
        shortest === undefined || root.length < shortest.length ? root : shortest, undefined);
    const files = new Map<string, GitFileDecoration>();
    const folders = new Map<string, GitDecorationTone>();
    for (const change of changes) {
        const absolute = normalize(change.filePath);
        const path = base && absolute.startsWith(`${base}/`) ? absolute.slice(base.length + 1) : absolute.replace(/^\/+/, '');
        if (!path) continue;
        const decoration = decorationFor(change);
        const current = files.get(path);
        if (!current || TONE_PRIORITY[decoration.tone] > TONE_PRIORITY[current.tone]) files.set(path, decoration);
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i++) {
            const folder = parts.slice(0, i).join('/');
            const existing = folders.get(folder);
            if (!existing || TONE_PRIORITY[decoration.tone] > TONE_PRIORITY[existing]) folders.set(folder, decoration.tone);
        }
    }
    return { files, folders };
}

const GIT_REFRESH_DEBOUNCE_MS = 400;

/**
 * Reads the workspace's working-tree changes from its owning server and keeps them current: re-read (debounced)
 * whenever `refreshKey` changes. Failures (not a Git repository, server unavailable) leave the tree undecorated.
 */
export function useExplorerGitDecorations(
    workspaceId: string,
    routingRef: string | null | undefined,
    refreshKey: number,
    enabled = true,
): GitDecorations {
    const [decorations, setDecorations] = useState<GitDecorations>(EMPTY_GIT_DECORATIONS);
    const generation = useRef(0);
    const owner = routingRef === undefined ? workspaceId : routingRef;

    useEffect(() => {
        generation.current++;
        setDecorations(EMPTY_GIT_DECORATIONS);
    }, [workspaceId, owner]);

    useEffect(() => {
        if (!enabled || resolveCloneRoute(owner).kind === 'unresolved-remote') return;
        const run = ++generation.current;
        const timer = setTimeout(() => {
            readWorkingTree(getCocClientForWorkspace(owner), workspaceId)
                .then(response => {
                    if (run === generation.current) setDecorations(buildGitDecorations(response.changes ?? []));
                })
                .catch(() => {
                    if (run === generation.current) setDecorations(EMPTY_GIT_DECORATIONS);
                });
        }, refreshKey === 0 ? 0 : GIT_REFRESH_DEBOUNCE_MS);
        return () => clearTimeout(timer);
    }, [workspaceId, owner, refreshKey, enabled]);

    return decorations;
}
