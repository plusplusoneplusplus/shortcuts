/**
 * Auto-fix (CI & conflicts) state and toggle for a sandbox thread's PR chip.
 *
 * Project threads get it on by default when they open the PR; turning it off sticks.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Trigger } from '@plusplusoneplusplus/coc-shared/coc';
import { syntheticRemoteUrlForDetectedPr } from '@plusplusoneplusplus/coc-shared/git/pull-request-detection';
import { getCocClientFor, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { triggersApi } from '../../api/chatAutomations';
import { resolveCanonicalOriginId } from '../../repos/originScope';
import { parsePrLinkHref } from './linkChipModel';
import type { PrStatusLine } from './prStatusModel';
import { StatusRow } from './PrHoverCard';
import { startLiveRead } from '../../api/liveRead';
import { tr } from '../../../i18n';

/** Where a thread's PR watches live: the server running the chat, its workspace and the chat. */
export interface PrAutoFixOwner {
    /** The owning server's base URL; undefined for this server. */
    baseUrl?: string;
    workspaceId: string;
    processId: string;
}

export type PrAutoFixState = 'off' | 'on' | 'fixing' | 'gave-up' | 'paused';

/** The PR's watch for `processId`: an active or paused ci-failure monitor on `prId`. */
export function findPrWatch(triggers: readonly Trigger[], processId: string, prId: string): Trigger | null {
    return triggers.find(t => t.processId === processId && t.event.type === 'condition-monitor'
        && t.event.monitor === 'ci-failure' && t.event.prId === prId
        && (t.status === 'active' || t.status === 'paused')) ?? null;
}

/** The state a watch shows. */
export function prAutoFixState(watch: Trigger | null): PrAutoFixState {
    if (!watch) {return 'off';}
    if (watch.status === 'paused') {return 'paused';}
    if (watch.inFlight) {return 'fixing';}
    if (watch.event.monitor === 'ci-failure' && watch.event.repairGaveUp) {return 'gave-up';}
    return 'on';
}

/** Strip the trailing "; human action required" boilerplate from a status. */
function plainReason(status: string): string {
    return status.replace(/;\s*human action required\s*$/i, '').trim();
}

/** The card's auto-fix line. */
export function prAutoFixLine(watch: Trigger | null): PrStatusLine {
    const state = prAutoFixState(watch);
    const status = watch?.event.monitor === 'ci-failure' ? watch.event.repairStatus : undefined;
    const conflicts = watch?.event.monitor === 'ci-failure' && watch.event.repairScope === 'ci-and-conflicts';
    switch (state) {
        case 'off': return { text: tr('shared.autoFixOff'), tone: 'neutral' };
        case 'paused': return { text: tr('shared.autoFixPaused'), tone: 'neutral' };
        case 'fixing': return { text: status && /conflict/i.test(status) ? tr('shared.autoFixFixingMergeConflict') : tr('shared.autoFixFixing'), tone: 'running' };
        case 'gave-up': return { text: tr('shared.autoFixGaveUpStatus', { status: plainReason(status ?? tr('shared.needsAPerson')) }), tone: 'fail' };
        default: return { text: conflicts ? tr('shared.autoFixOnCiConflicts') : tr('shared.autoFixOnCiOnly'), tone: 'pass' };
    }
}

/** The origin a sandbox PR's watch is keyed by: the PR repo's canonical origin in the sandbox workspace. */
export function sandboxPrOriginId(workspaceId: string, prUrl: string): string | null {
    const ref = parsePrLinkHref(prUrl);
    if (!ref) {return null;}
    const remoteUrl = syntheticRemoteUrlForDetectedPr({ ...ref, toolCallId: '' });
    return remoteUrl ? resolveCanonicalOriginId({ workspaceId, remoteUrl }) : null;
}

const POLL_MS = 20_000;

export interface UsePrAutoFixResult {
    watch: Trigger | null;
    loaded: boolean;
    busy: boolean;
    error: string | null;
    toggle: () => Promise<void>;
}

/** Reads (and polls) the PR's watch on its owning server; `toggle` turns auto-fix on (CI & conflicts) or off. */
export function usePrAutoFix(owner: PrAutoFixOwner | undefined, prUrl: string): UsePrAutoFixResult {
    const prId = String(parsePrLinkHref(prUrl)?.number ?? '');
    const [watch, setWatch] = useState<Trigger | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const scope = owner && prId ? JSON.stringify([owner.baseUrl ?? '', owner.workspaceId, owner.processId, prId]) : '';
    const scopeRef = useRef(scope);
    scopeRef.current = scope;
    const api = useCallback(() => triggersApi(getCocClientFor(owner?.baseUrl)), [owner?.baseUrl]);

    const read = useCallback(async () => {
        if (!owner || !prId) {return;}
        const at = scope;
        try {
            const found = findPrWatch(await api().list(owner.workspaceId), owner.processId, prId);
            if (scopeRef.current === at) {setWatch(found); setLoaded(true);}
        } catch {
            if (scopeRef.current === at) {setLoaded(true);}
        }
    }, [scope]);

    useEffect(() => {
        setWatch(null);
        setLoaded(false);
        setError(null);
        if (!scope) {return;}
        return startLiveRead({ read, everyMs: POLL_MS }).stop;
    }, [scope]);

    const toggle = useCallback(async () => {
        if (!owner || !prId || busy) {return;}
        setBusy(true);
        setError(null);
        try {
            if (watch) {
                await api().delete(owner.workspaceId, watch.id);
                setWatch(null);
            } else {
                const originId = sandboxPrOriginId(owner.workspaceId, prUrl);
                if (!originId) {throw new Error(tr('shared.thisPullRequestLinkIsNot'));}
                setWatch(await api().create(owner.workspaceId, {
                    processId: owner.processId,
                    event: { type: 'condition-monitor', monitor: 'ci-failure', originId, prId, repairScope: 'ci-and-conflicts' },
                }));
            }
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, watch ? tr('shared.couldNotTurnAutoFixOff') : tr('shared.couldNotTurnAutoFixOn')));
        } finally {
            setBusy(false);
        }
    }, [scope, watch, busy, prUrl]);

    return { watch, loaded, busy, error, toggle };
}

/** The hover card's auto-fix line with its on/off switch. */
export function PrAutoFixRow({ autoFix }: { autoFix: UsePrAutoFixResult }) {
    const { watch, loaded, busy, error, toggle } = autoFix;
    if (!loaded) {return null;}
    const on = !!watch;
    return (
        <div className="mt-1.5 border-t border-[#ececec] pt-1.5 dark:border-[#333]" data-testid="pr-card-autofix">
            <div className="flex min-w-0 items-center gap-2">
                <div className="min-w-0 flex-1"><StatusRow line={prAutoFixLine(watch)} testId="pr-card-autofix-status" /></div>
                <button type="button" role="switch" aria-checked={on} disabled={busy}
                    aria-label={on ? tr('shared.turnAutoFixOff') : tr('shared.turnAutoFixOnForCi')}
                    title={on ? tr('shared.stopFixingCiFailuresAndMerge') : tr('shared.fixCiFailuresAndMergeConflicts')}
                    data-testid="pr-card-autofix-toggle"
                    onClick={event => { event.preventDefault(); event.stopPropagation(); void toggle(); }}
                    className={`relative h-4 w-7 flex-none rounded-full transition-colors disabled:opacity-50 ${on ? 'bg-[#5b4bdb] dark:bg-[#8577f5]' : 'bg-[#c8c8c8] dark:bg-[#4a4a4a]'}`}>
                    <span aria-hidden="true" className={`absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all ${on ? 'left-[14px]' : 'left-0.5'}`} />
                </button>
            </div>
            {error && <div className="mt-0.5 text-[11.5px] text-[#cf222e] dark:text-[#f85149]" data-testid="pr-card-autofix-error">{error}</div>}
        </div>
    );
}
