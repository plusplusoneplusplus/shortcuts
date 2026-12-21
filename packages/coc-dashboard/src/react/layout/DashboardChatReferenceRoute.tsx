import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { parseDashboardChatReference, resolveDashboardChatReference } from '../shared/dashboard-discovery/chat-reference';
import { getDashboardTopology, subscribeDashboardTopology } from '../shared/dashboard-discovery/topology';
import { openUnifiedPanelTab } from '../features/repo-detail/unified-right-panel/unifiedPanelOpen';
import { WORKSPACE_PREVIEW_PREFIX } from '../shared/file-viewer/workspacePreview';
import { isSandboxWorkspaceId } from '../repos/virtualWorkspaceIds';

const WorkspaceChatView = lazy(() => import('../repos/UnlistedWorkspaceChat').then(module => ({ default: module.WorkspaceChatView })));
type ResolvedReference = Awaited<ReturnType<typeof resolveDashboardChatReference>>;

/** Hold direct links outside workspace rendering until their exact destination is verified. */
export function DashboardChatReferenceRoute({ hash }: { hash: string }) {
    const [attempt, setAttempt] = useState(0);
    const [checking, setChecking] = useState(true);
    const topology = useSyncExternalStore(subscribeDashboardTopology, getDashboardTopology);
    const [resolved, setResolved] = useState<{ hash: string; topology: typeof topology; target: ResolvedReference } | null>(null);
    const failed = useRef<{ hash: string; attempt: number } | null>(null);
    // Missing ordinary workspaces cannot be opened through workspace navigation.
    const [goneFrom, setGoneFrom] = useState<string | null>(null);

    useEffect(() => {
        if (failed.current?.hash === hash && failed.current.attempt === attempt) return;
        failed.current = null;
        const reference = parseDashboardChatReference(hash);
        setChecking(true);
        setGoneFrom(null);
        setResolved(null);
        let stopped = false;
        let controller: AbortController | undefined;
        const stop = () => {
            stopped = true;
            controller?.abort();
            clearTimeout(deadline);
        };
        const fail = () => {
            stop();
            failed.current = { hash, attempt };
            setChecking(false);
        };
        const deadline = setTimeout(fail, 10_000);
        const refresh = () => {
            if (stopped || location.hash !== hash) return;
            controller?.abort();
            controller = undefined;
            if (!reference) { fail(); return; }
            const matches = getDashboardTopology().routes.filter(({ row }) =>
                row.serverIdentity === reference.serverIdentity && row.workspaceId === reference.workspaceId);
            if (!matches.some(({ row }) => row.online)) {
                // Initial topology/identity observations may still be loading.
                if (matches.length) { fail(); return; }
                const server = topology.servers.find(s => s.serverIdentity === reference.serverIdentity && s.online);
                if (!server) return;
                if (!isSandboxWorkspaceId(reference.workspaceId)) { setGoneFrom(server.serverLabel); fail(); return; }
            }
            const current = new AbortController();
            controller = current;
            void resolveDashboardChatReference(reference, current.signal).then(result => {
                if (stopped || current.signal.aborted || location.hash !== hash) return;
                stop();
                if (result.unlistedOwner) {
                    setResolved({ hash, topology, target: result });
                    return;
                }
                if (result.artifactPath !== undefined) {
                    openUnifiedPanelTab(result.workspaceId, {
                        kind: 'file', ownerWorkspaceId: result.workspaceId,
                        ownerRoutingRef: result.selectionId === result.workspaceId ? null : result.selectionId,
                        chatId: result.processId, resourceId: WORKSPACE_PREVIEW_PREFIX + result.artifactPath,
                        label: result.artifactPath.replace(/\\/g, '/').split('/').pop() || 'Artifact',
                    });
                }
                window.history.replaceState(null, '', result.href);
                window.dispatchEvent(new HashChangeEvent('hashchange'));
            }, () => {
                if (!stopped && !current.signal.aborted && location.hash === hash) fail();
            });
        };
        window.addEventListener('pagehide', fail);
        // Cancel synchronously, including before React processes a route change.
        const onHashChange = () => { if (location.hash !== hash) stop(); };
        window.addEventListener('hashchange', onHashChange);
        refresh();
        return () => {
            stop();
            window.removeEventListener('pagehide', fail);
            window.removeEventListener('hashchange', onHashChange);
        };
    }, [hash, attempt, topology]);

    if (resolved?.hash === hash && resolved.topology === topology && resolved.target.unlistedOwner) {
        const { processId, unlistedOwner } = resolved.target;
        // A retained chat does not prove its checkout exists. Reading must not restore
        // a sandbox, select an unrelated workspace, or enable execution controls.
        return (
            <div className="flex min-h-0 flex-1 flex-col" data-testid="chat-reference-transcript">
                <p className="m-0 px-4 py-2 text-[12px] text-[#616161] dark:text-[#a0a0a0]">Read-only chat. Open its project thread to send a message.</p>
                <Suspense fallback={<div role="status" className="p-6">Loading chat…</div>}>
                    <WorkspaceChatView key={`${hash}|${topology.revision}`} taskId={processId}
                        owner={unlistedOwner} readOnly />
                </Suspense>
            </div>
        );
    }

    const retry = (
        <button type="button" onClick={() => setAttempt(value => value + 1)} data-testid="chat-reference-retry"
            className="rounded-md border border-[#e0e0e0] px-3 py-1 text-[13px] text-[#333] hover:bg-[#f3f3f3] dark:border-[#3c3c3c] dark:text-[#d0d0d0] dark:hover:bg-[#2a2a2a]">
            Retry
        </button>
    );
    return <div role="status" aria-live="polite" data-testid="chat-reference-route"
        className="flex flex-col items-start gap-3 p-6 text-[13px] text-[#616161] dark:text-[#a0a0a0]">
        {checking ? 'Checking referenced chat or artifact…' : goneFrom !== null ? <>
            <p className="m-0 max-w-[560px] text-[#1e1e1e] dark:text-[#e0e0e0]" data-testid="chat-reference-gone">This chat's workspace is no longer on {goneFrom}. Its sandbox may have been closed. Threads of a project open from the project's Threads tab.</p>
            {retry}
        </> : <>
            <p className="m-0 max-w-[560px] text-[#1e1e1e] dark:text-[#e0e0e0]">Referenced chat or artifact unavailable. Reconnect its server and try again.</p>
            {retry}
        </>}
    </div>;
}
