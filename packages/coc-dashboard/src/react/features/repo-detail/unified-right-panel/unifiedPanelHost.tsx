/**
 * unifiedPanelHost — the context that tells a chat subtree "a unified right
 * panel is on screen for you" (AC-04).
 *
 * `openUnifiedPanelTab` writes straight through the store, so an entry point
 * can file a tab from anywhere. That is exactly why the *decision* to reroute
 * needs a signal: `ChatDetail` renders under a dozen hosts (pop-out windows,
 * note editors, PR/commit side panels, work items). Rerouting a diff or a
 * source link into a panel that is not mounted there would make the resource
 * vanish instead of opening. So the two dock hosts — `RepoDetail` and
 * `RepoGroupView` — publish their panel here, and everything below them asks.
 *
 * Two fields are load-bearing for chat entry points:
 *  - `workspaceId` is the panel's SCOPE (the group id inside a repo group), the
 *    key its store is saved under — not necessarily the clone a resource's
 *    bytes come from, which travels as the descriptor's `ownerWorkspaceId`.
 *  - `chatId` is the chat whose tabs the panel currently shows. An entry point
 *    in a *different* chat must not reroute: its tab would be filed under its
 *    own scope, invisible in the strip, and the reveal would pop an empty
 *    panel open. `useUnifiedPanelHostForChat` is that check, so callers cannot
 *    forget it.
 */

import { createContext, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';

export interface UnifiedPanelHost {
    /** The panel's scope/storage workspace id (a group id inside a repo group). */
    workspaceId: string;
    /** The chat whose tabs the panel is currently showing, or null for none. */
    chatId: string | null;
    /** Remote clone key of the panel's workspace; null or absent for a local owner. */
    routingRef?: string | null;
}

const UnifiedPanelHostContext = createContext<UnifiedPanelHost | null>(null);

export interface UnifiedPanelHostProviderProps {
    /** The published host, or null when the unified panel is not the right surface here. */
    host: UnifiedPanelHost | null;
    children: ReactNode;
}

/**
 * Publish (or explicitly un-publish) the unified panel to this subtree. Pass
 * `host={null}` with the flag off or the dock unavailable — consumers then see
 * exactly what they see outside a dock host, so there is one code path for
 * "no panel here" rather than a flag check duplicated at every entry point.
 */
export function UnifiedPanelHostProvider({ host, children }: UnifiedPanelHostProviderProps) {
    const value = useMemo(
        () => (host === null ? null : { workspaceId: host.workspaceId, chatId: host.chatId, routingRef: host.routingRef ?? null }),
        // `workspaceId` is a non-optional string, so `undefined` here means
        // "no host" — the null case cannot alias a real one.
        [host?.workspaceId, host?.chatId, host?.routingRef],
    );
    return (
        <UnifiedPanelHostContext.Provider value={value}>
            {children}
        </UnifiedPanelHostContext.Provider>
    );
}

/** The unified panel hosting this subtree, or null when there is none. */
export function useUnifiedPanelHost(): UnifiedPanelHost | null {
    return useContext(UnifiedPanelHostContext);
}

/**
 * The hosting panel, but only when it is currently showing `chatId`'s tabs.
 *
 * Entry points inside a chat use this one: a resource opened from a background
 * chat belongs to that chat's tab set, which the panel is not displaying, so
 * rerouting it would hide the resource instead of showing it. Those callers
 * keep their existing in-chat surface.
 */
export function useUnifiedPanelHostForChat(chatId: string | null | undefined): UnifiedPanelHost | null {
    const host = useUnifiedPanelHost();
    if (host === null) return null;
    if (!chatId || host.chatId !== chatId) return null;
    return host;
}

/**
 * A chat shown *inside* the panel (a project thread opened in the Threads
 * tab), whose canvases and artifacts may still open as panel tabs.
 *
 * That chat sits under `host={null}`: its file links, diffs and commits keep
 * their own in-thread surfaces, because rerouting them would cover the thread
 * the user is reading. Canvases and artifacts are the exception — they have no
 * in-thread surface besides the inline preview, and the panel can show them as
 * tabs of the chat it is displaying (`host.chatId`) next to the Threads tab.
 */
export interface CanvasTabGuest {
    /** The chat rendered inside the panel. */
    chatId: string;
    /** The panel hosting it; its tabs are filed under `host.chatId`. */
    host: UnifiedPanelHost;
}

const CanvasTabGuestContext = createContext<CanvasTabGuest | null>(null);

export function CanvasTabGuestProvider({ guest, children }: { guest: CanvasTabGuest | null; children: ReactNode }) {
    const value = useMemo(
        () => (guest === null || !guest.host.chatId ? null : guest),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [guest?.chatId, guest?.host.workspaceId, guest?.host.chatId, guest?.host.routingRef],
    );
    return <CanvasTabGuestContext.Provider value={value}>{children}</CanvasTabGuestContext.Provider>;
}

/** The guest panel for canvas/artifact links in this subtree, whatever chat they belong to. */
export function useCanvasTabGuestHost(): UnifiedPanelHost | null {
    return useContext(CanvasTabGuestContext)?.host ?? null;
}

/**
 * Where `chatId`'s canvases and artifacts open as tabs: the panel showing that
 * chat, else the panel the chat is embedded in (see {@link CanvasTabGuest}).
 */
export function useCanvasTabHostForChat(chatId: string | null | undefined): UnifiedPanelHost | null {
    const own = useUnifiedPanelHostForChat(chatId);
    const guest = useContext(CanvasTabGuestContext);
    if (own !== null) return own;
    if (!chatId || guest === null || guest.chatId !== chatId) return null;
    return guest.host;
}
