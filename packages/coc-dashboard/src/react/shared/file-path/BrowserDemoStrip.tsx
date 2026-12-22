import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { desktopBrowserBridge, type BrowserDemoCommand, type BrowserDemoState } from './browser-bridge';
import { getBrowserDemoForOwner, getBrowserDemoForView, isBrowserDemoChatInView, runBrowserDemoCommand, subscribeBrowserDemos } from './browser-demo';
import { isBrowserDemoRecordingEnabled } from '../../utils/config';
import { tr } from '../../../i18n';

export interface BrowserDemoStripProps {
    /** The tab's concrete owner workspace. */
    workspaceId?: string;
    /** The conversation a recording from this tab belongs to; null when there is none. */
    processId: string | null;
    /** The tab's routing session key. */
    routingRef: string;
    viewId: string;
    /** A web page is open in the tab, so recording can start. */
    ready: boolean;
    /** The tab is the selected, visible one: a recording counts switching to it. */
    active?: boolean;
    /** Open the review for a stopped demo; absent until review is available. */
    onReview?: (state: BrowserDemoState) => void;
}

const PAUSE_TEXT: Record<string, string> = {
    user: tr('shared.paused'),
    scope: tr('shared.pausedOpenThisChatToContinue'),
    disconnected: tr('shared.pausedServerDisconnected'),
};

/**
 * Record controls and the recording indicator. They live in the SPA toolbar, never in
 * page content, so pages cannot spoof or hide them.
 */
export function BrowserDemoStrip({ workspaceId, processId, routingRef, viewId, ready, active, onReview }: BrowserDemoStripProps) {
    const viewDemo = useSyncExternalStore(subscribeBrowserDemos,
        useCallback(() => getBrowserDemoForView(routingRef, viewId), [routingRef, viewId]), () => null);
    const owner = workspaceId && processId ? { workspaceId, processId, routingRef } : null;
    const ownerDemo = useSyncExternalStore(subscribeBrowserDemos,
        useCallback(() => owner ? getBrowserDemoForOwner(owner) : null, [workspaceId, processId, routingRef]), () => null);
    const demo = viewDemo ?? (ownerDemo?.status === 'stopped' ? ownerDemo : null);
    const [error, setError] = useState<{ viewId: string; text: string } | null>(null);
    const [confirmDiscard, setConfirmDiscard] = useState<string | null>(null);
    const [pending, setPending] = useState(false);
    const captureOwner = demo?.owner ?? owner;
    const inView = useSyncExternalStore(subscribeBrowserDemos,
        () => captureOwner ? isBrowserDemoChatInView(captureOwner) : false, () => false);
    const recordingHere = active && demo?.status === 'recording' ? demo.id : null;
    useEffect(() => {
        if (recordingHere) void runBrowserDemoCommand({ action: 'switch', viewId });
    }, [recordingHere, viewId]);
    const enabled = isBrowserDemoRecordingEnabled();
    // A running recording stays controllable even if the setting turns off mid-way.
    if (!demo && !enabled) return null;

    const run = async (command: BrowserDemoCommand) => {
        setError(null);
        setPending(true);
        try {
            const result = await runBrowserDemoCommand(command);
            if (!result.ok) {
                setError({ viewId, text: result.reason === 'engine-unsupported' || result.reason === 'handshake-failed'
                    ? tr('shared.demoRecordingIsUnavailableInThis', { message: result.message }) : result.message });
            }
            return result.ok;
        } finally {
            setPending(false);
        }
    };
    const button = 'rounded-lg border border-black/10 dark:border-white/15 px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10 focus-visible:outline focus-visible:outline-2 disabled:opacity-50 disabled:cursor-default';
    const errorText = error?.viewId === viewId ? error.text : null;
    const alert = errorText && <span className="w-full break-words" role="alert" data-testid="browser-demo-error">{errorText}</span>;

    if (!demo) {
        const supported = Boolean(desktopBrowserBridge()?.demo);
        const capturing = ownerDemo && ownerDemo.status !== 'stopped' ? ownerDemo : null;
        const reason = !supported ? tr('shared.demoRecordingIsUnavailableInThis2')
            : !owner ? tr('shared.openAChatToRecordA')
            : !inView ? tr('shared.openTheRecordingChatToContinue')
            : ownerDemo?.status === 'stopped' ? tr('shared.reviewOrDiscardThisChatsDemo')
            : !ready ? tr('shared.openAWebPageToRecord') : null;
        if (capturing) {
            return <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="browser-demo-add">
                <button type="button" className={button} disabled={pending || !ready || !inView}
                    title={ready ? tr('shared.captureThisTabInTheChats') : tr('shared.openAWebPageFirst')}
                    onClick={() => { void run({ action: 'add-tab', id: capturing.id, viewId }); }}>{tr('shared.addToRecording')}</button>
                {alert}
            </div>;
        }
        return <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="browser-demo-record">
            <button type="button" className={button} disabled={pending || reason !== null} title={reason ?? tr('shared.recordYourStepsInThisTab')}
                aria-label={tr('shared.recordDemo')} onClick={() => { if (owner) void run({ action: 'start', owner, viewId }); }}>
                <span aria-hidden="true" className="mr-1 inline-block h-2 w-2 rounded-full bg-[#d13438]" />{tr('shared.record')}
            </button>
            {!supported && <span role="status">{reason}</span>}
            {alert}
        </div>;
    }

    const steps = tr('shared.countSteps', { count: demo.stepCount });
    const tabs = tr('shared.countTabs', { count: demo.tabCount });
    const label = demo.status === 'recording' ? tr('shared.recordingDemoStepsTabs', { steps, tabs })
        : demo.status === 'paused' ? `${PAUSE_TEXT[demo.pauseReason ?? 'user']} · ${steps} · ${tabs}`
        : tr('shared.demoReadyToReviewStepsTabs', { steps, tabs });
    const discarding = confirmDiscard === demo.id;
    return <div className="w-full min-w-0 flex flex-wrap items-center gap-2 rounded-xl bg-black/[.03] dark:bg-white/[.04] p-2 text-xs"
        data-testid="browser-demo-strip" data-status={demo.status}>
        <span aria-hidden="true" className={`inline-block h-2 w-2 rounded-full ${demo.status === 'recording' ? 'bg-[#d13438] motion-safe:animate-pulse' : 'bg-[#8a8886]'}`} />
        <span role="status" aria-live="polite">{label}</span>
        {discarding ? <>
            <span>{tr('shared.discardThisDemoStepsAreDeleted')}</span>
            <button type="button" className={button} disabled={pending}
                onClick={() => { void run({ action: 'discard', id: demo.id }).then(ok => { if (ok) setConfirmDiscard(null); }); }}>{tr('shared.discardDemo')}</button>
            <button type="button" className={button} onClick={() => setConfirmDiscard(null)}>{tr('shared.keep')}</button>
        </> : <>
            {demo.status === 'recording' && <button type="button" className={button} disabled={pending} onClick={() => { void run({ action: 'pause', id: demo.id, reason: 'user' }); }}>{tr('shared.pause')}</button>}
            {demo.status === 'paused' && <button type="button" className={button} disabled={pending || !inView}
                title={!inView ? tr('shared.openTheRecordingChatToContinue') : undefined}
                onClick={() => { void run({ action: 'resume', id: demo.id }); }}>{tr('shared.resume')}</button>}
            {demo.status !== 'stopped' && <button type="button" className={button} disabled={pending} onClick={() => {
                void run({ action: 'stop', id: demo.id }).then(ok => { if (ok && onReview) onReview(demo); });
            }}>{tr('shared.stop')}</button>}
            {demo.status === 'stopped' && onReview && <button type="button" className={button} onClick={() => onReview(demo)}>{tr('shared.review')}</button>}
            {demo.status === 'stopped' && <button type="button" className={button} disabled={pending || !inView}
                title={!inView ? tr('shared.openTheRecordingChatToContinue') : undefined}
                onClick={() => { void run({ action: 'resume', id: demo.id }); }}>{tr('shared.resumeRecording')}</button>}
            <button type="button" className={button} disabled={pending} onClick={() => setConfirmDiscard(demo.id)}>{tr('shared.discard')}</button>
        </>}
        {demo.incomplete && <span className="w-full" role="note">{tr('shared.someStepsCouldNotBeCaptured2')}</span>}
        {demo.status !== 'stopped' && <span className="w-full opacity-70">{tr('shared.aiBrowserInputIsPausedFor')}</span>}
        {alert}
    </div>;
}
