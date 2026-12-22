import { useEffect, useState } from 'react';
import {
    parseProcessLink, resolveProcessLink, ProcessLinkError,
    type ProcessLinkFailure, type ProcessLinkRef, type ProcessLinkTarget,
} from '../shared/dashboard-discovery/process-link';
import { subscribeDashboardTopology } from '../shared/dashboard-discovery/topology';
import { tr } from '../../i18n';

const DEADLINE_MS = 10_000;
const BACK_HASH = '#repos';

interface Failure { reason: ProcessLinkFailure | 'invalid'; serverLabel?: string }

/**
 * Where a found chat opens. Returns the hash to open, or null when this look
 * cannot show the chat (the message says so). Defaults to the chat's workspace page.
 */
export type ProcessLinkHref = (target: ProcessLinkTarget) => string | null | Promise<string | null>;

function describe(failure: Failure, ref: ProcessLinkRef | null): string {
    const where = failure.serverLabel ?? ref?.serverIdentity ?? tr('layout.theServer');
    switch (failure.reason) {
        case 'not-found': return tr('layout.thereIsNoChatWithThe', { processId: ref?.processId, value: failure.serverLabel ? ` ${tr('layout.onServerLabel', { serverLabel: failure.serverLabel })}` : '' });
        case 'server-unreachable': return tr('layout.couldNotReachWhereToLook', { where });
        case 'server-unknown': return tr('layout.thisDashboardIsNotConnectedTo', { where });
        case 'unavailable': return tr('layout.thisChatExistsButItCannot');
        default: return tr('layout.thisChatLinkIsNotValid');
    }
}

/**
 * Opens a `#process/<id>` link: finds the chat and its workspace from the server,
 * then replaces the link with the chat's own address (so Back and reload land on
 * the chat). Says why in plain words when it cannot; never an empty page.
 */
export function ProcessLinkRoute({ hash, resolveHref }: { hash: string; resolveHref?: ProcessLinkHref }) {
    const [attempt, setAttempt] = useState(0);
    const [failure, setFailure] = useState<Failure | null>(null);
    const ref = parseProcessLink(hash);

    useEffect(() => {
        const link = parseProcessLink(hash);
        setFailure(null);
        if (!link) { setFailure({ reason: 'invalid' }); return undefined; }
        let stopped = false;
        let controller: AbortController | undefined;
        let lastFailure: Failure = { reason: 'server-unreachable' };
        const stop = () => {
            stopped = true;
            controller?.abort();
            clearTimeout(deadline);
        };
        const fail = (next: Failure) => { stop(); setFailure(next); };
        const deadline = setTimeout(() => fail(lastFailure), DEADLINE_MS);
        const refresh = () => {
            if (stopped || location.hash !== hash) return;
            controller?.abort();
            const current = new AbortController();
            controller = current;
            void (async () => {
                const target = await resolveProcessLink(link, current.signal);
                const href = resolveHref ? await resolveHref(target) : target.href;
                return { target, href };
            })().then(({ href }) => {
                if (stopped || current.signal.aborted || location.hash !== hash) return;
                if (!href) { fail({ reason: 'unavailable' }); return; }
                stop();
                window.history.replaceState(null, '', href);
                window.dispatchEvent(new HashChangeEvent('hashchange'));
            }, (error: unknown) => {
                if (stopped || current.signal.aborted || location.hash !== hash) return;
                const known = error instanceof ProcessLinkError ? error : new ProcessLinkError('server-unreachable', tr('layout.theServerDidNotAnswer'));
                lastFailure = { reason: known.reason, serverLabel: known.serverLabel };
                // A server the topology has not listed yet may still appear; wait for it up to the deadline.
                if (known.reason !== 'server-unknown') fail(lastFailure);
            });
        };
        const unsubscribe = subscribeDashboardTopology(refresh);
        const onHashChange = () => { if (location.hash !== hash) stop(); };
        window.addEventListener('hashchange', onHashChange);
        refresh();
        return () => {
            stop();
            unsubscribe();
            window.removeEventListener('hashchange', onHashChange);
        };
    }, [hash, attempt, resolveHref]);

    return <div role="status" aria-live="polite" data-testid="process-link-route"
        className="flex flex-col items-start gap-3 p-6 text-[13px] text-[#616161] dark:text-[#a0a0a0]">
        {failure === null ? tr('layout.openingChat') : <>
            <p className="m-0 max-w-[560px] text-[#1e1e1e] dark:text-[#e0e0e0]" data-testid="process-link-failure" data-reason={failure.reason}>
                {describe(failure, ref)}
            </p>
            <div className="flex items-center gap-3">
                {failure.reason !== 'not-found' && failure.reason !== 'invalid' && (
                    <button type="button" onClick={() => setAttempt(value => value + 1)} data-testid="process-link-retry"
                        className="rounded-md border border-[#e0e0e0] px-3 py-1 text-[13px] text-[#333] hover:bg-[#f3f3f3] dark:border-[#3c3c3c] dark:text-[#d0d0d0] dark:hover:bg-[#2a2a2a]">
                        {tr('common.retry')}
                    </button>
                )}
                <a href={BACK_HASH} data-testid="process-link-back" className="text-[#5b4bdb] hover:underline">{tr('layout.backToTheDashboard')}</a>
            </div>
        </>}
    </div>;
}
