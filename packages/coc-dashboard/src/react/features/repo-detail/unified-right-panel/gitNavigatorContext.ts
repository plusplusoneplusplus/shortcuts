import { createContext } from 'react';

/** Notifies a narrow Git host when a list selection opens its detail. */
export const GitNavigatorOpenDetailContext = createContext<(() => void) | null>(null);

const openDetailEvent = 'coc:open-git-navigator-detail';
const pendingDetailRequests = new Set<string>();

export function requestGitNavigatorDetail(workspaceId: string): void {
    pendingDetailRequests.add(workspaceId);
    window.dispatchEvent(new CustomEvent(openDetailEvent, { detail: workspaceId }));
}

export function onGitNavigatorDetailRequest(workspaceId: string, open: () => void): () => void {
    const listener = (event: Event) => {
        if ((event as CustomEvent<string>).detail !== workspaceId) return;
        pendingDetailRequests.delete(workspaceId);
        open();
    };
    window.addEventListener(openDetailEvent, listener);
    if (pendingDetailRequests.delete(workspaceId)) open();
    return () => window.removeEventListener(openDetailEvent, listener);
}
