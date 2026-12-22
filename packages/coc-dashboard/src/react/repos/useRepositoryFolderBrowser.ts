import { useCallback, useEffect, useRef, useState } from 'react';
import { browseWorkspaceFolders, getRepositoryApiErrorMessage } from './repositoryService';
import { describeServerFailure, type ServerSelection } from './useServerSelection';
import type { BrowseWorkspaceFoldersResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { tr } from '../../i18n';

export type BrowserResponse = BrowseWorkspaceFoldersResponse;
export type BrowserEntry = NonNullable<BrowserResponse['entries']>[number];

export function getPathLeaf(path: string): string {
    return path.replace(/[/\\]+$/, '').split(/[/\\]+/).filter(Boolean).pop() || '';
}

export function joinBrowserPath(base: string, child: string): string {
    if (!base) return child;
    if (/[/\\]$/.test(base)) return `${base}${child}`;
    return `${base}${base.includes('\\') ? '\\' : '/'}${child}`;
}

interface Options {
    open: boolean;
    server: ServerSelection;
    onSelect?: (data: BrowserResponse) => void;
    formatError?: (error: unknown) => string;
}

function browserOwner(server: ServerSelection['selected']): string {
    return JSON.stringify([server.id, server.baseUrl]);
}

const emptyBrowser = () => ({
    browserPath: '',
    browserEntries: [] as BrowserEntry[],
    browserParent: null as string | null,
    browserLoading: false,
    browserDrives: [] as string[],
    browseRoots: [] as Array<{ label: string; path: string }>,
    browserError: null as string | null,
});

/** Owns one dialog's filesystem reads, including stale reads. */
export function useRepositoryFolderBrowser(options: Options) {
    const [state, setState] = useState(emptyBrowser);
    const latest = useRef(options);
    const sequence = useRef(0);
    const activeRequest = useRef<{ generation: number; owner: string; awaitingOwner: boolean } | null>(null);
    const previousOwner = browserOwner(latest.current.server.selected);
    const owner = browserOwner(options.server.selected);
    if (latest.current.open !== options.open || previousOwner !== owner) {
        const request = activeRequest.current;
        const wasCurrent = request?.generation === sequence.current;
        sequence.current++;
        // A server dropdown starts its new read before React commits the selection.
        // Only that explicitly targeted read may cross its one expected owner change.
        if (options.open && latest.current.open && wasCurrent && request?.awaitingOwner && request.owner === owner) {
            request.generation = sequence.current;
            request.awaitingOwner = false;
        }
    }
    latest.current = options;

    const resetBrowser = useCallback(() => {
        sequence.current++;
        setState(emptyBrowser());
    }, []);

    useEffect(() => {
        if (!options.open) resetBrowser();
        return () => {
            sequence.current++;
        };
    }, [options.open, resetBrowser]);

    const navigateTo = useCallback(async (dir: string, targetServerId?: string) => {
        const { server } = latest.current;
        const target = server.resolveServer(targetServerId ?? server.serverId);
        const owner = browserOwner(target);
        const request = {
            generation: ++sequence.current,
            owner,
            awaitingOwner: owner !== browserOwner(server.selected),
        };
        activeRequest.current = request;
        const current = () => {
            const selected = latest.current.server.selected;
            return latest.current.open && request.generation === sequence.current
                && selected.id === target.id && selected.baseUrl === target.baseUrl;
        };
        const apply = (data: BrowserResponse) => {
            if (!current()) return;
            setState({
                browserPath: data.path,
                browserEntries: data.entries || [],
                browserParent: data.parent || null,
                browserLoading: false,
                browserDrives: Array.isArray(data.drives) ? data.drives : [],
                browseRoots: Array.isArray(data.browseRoots) ? data.browseRoots : [],
                browserError: null,
            });
            latest.current.onSelect?.(data);
        };
        setState(prev => ({ ...prev, browserLoading: true, browserError: null }));
        try {
            apply(await browseWorkspaceFolders(dir, target.baseUrl));
        } catch (error) {
            if (!current()) return;
            const browserError = describeServerFailure(
                latest.current.formatError?.(error)
                    ?? getRepositoryApiErrorMessage(error, tr('repos.unableToBrowseThisPath')),
                target,
            );
            setState(prev => ({ ...prev, browserEntries: [], browserParent: null, browseRoots: [], browserError }));
        } finally {
            if (current()) setState(prev => ({ ...prev, browserLoading: false }));
        }
    }, []);

    return { ...state, navigateTo, resetBrowser };
}

export type RepositoryFolderBrowser = ReturnType<typeof useRepositoryFolderBrowser>;
