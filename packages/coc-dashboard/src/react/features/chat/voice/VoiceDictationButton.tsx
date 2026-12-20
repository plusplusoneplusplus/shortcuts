/**
 * VoiceDictationButton — composer mic button. Click to start recording, click
 * again to stop. While dictating, a live waveform of the mic level sits to
 * the left of the button. Text arrives while you speak: a live preview of the phrase
 * (`onPartial`) and each finished phrase (`onTranscript`). Hidden unless the
 * `voice.enabled` admin setting is on.
 */

import { useContext, useEffect, useRef, type MutableRefObject } from 'react';
import { ToastContext } from '../../../contexts/ToastContext';
import { useVoiceDictationEnabled } from '../../../hooks/feature-flags/useVoiceDictationEnabled';
import { cn } from '../../../ui';
import { useVoiceDictation } from './useVoiceDictation';
import { VoiceWaveform } from './VoiceWaveform';
import type { DictationControl } from './useDictationDraft';

export interface VoiceDictationButtonProps {
    /** A finished phrase; replaces the live preview. */
    onTranscript: (text: string) => void;
    /** The phrase being spoken so far (live preview); the next call replaces it. */
    onPartial?: (text: string) => void;
    /** Text before the dictation, sent as context to the speech engine. */
    getContext?: () => string;
    /** The chat around the composer, sent as context so names and code words come out right. */
    getChatContext?: () => string;
    /** The whole recording re-transcribed after stop; may replace its phrases' text. */
    onFinal?: (text: string) => void;
    /** Dictation started (true) or fully ended (false). */
    onActiveChange?: (active: boolean) => void;
    /** Filled with this button's controls so the composer can end dictation on send. */
    controlRef?: MutableRefObject<DictationControl | null>;
    disabled?: boolean;
    testIdPrefix: string;
    className?: string;
    /** Start recording as soon as the button mounts (when dictation is enabled). */
    autoStart?: boolean;
}

export function VoiceDictationButton({ onTranscript, onPartial, getContext, getChatContext, onFinal, onActiveChange, controlRef, disabled, testIdPrefix, className, autoStart }: VoiceDictationButtonProps) {
    const enabled = useVoiceDictationEnabled();
    const { state, error, downloadPercent, start, toggle, cancel, subscribeLevels } = useVoiceDictation({ onTranscript, onPartial, getContext, getChatContext, onFinal });
    useEffect(() => {
        if (!controlRef) return;
        controlRef.current = { cancel };
        return () => { if (controlRef.current?.cancel === cancel) controlRef.current = null; };
    }, [controlRef, cancel]);
    const active = state !== 'idle';
    const onActiveChangeRef = useRef(onActiveChange);
    onActiveChangeRef.current = onActiveChange;
    useEffect(() => { onActiveChangeRef.current?.(active); }, [active]);
    // Only the first mount may auto-start; a later re-render must not restart
    // a recording the user stopped.
    const autoStartedRef = useRef(false);
    useEffect(() => {
        if (!autoStart || !enabled || autoStartedRef.current) return;
        autoStartedRef.current = true;
        void start();
    }, [autoStart, enabled, start]);
    const toastCtx = useContext(ToastContext);
    // The toast context value changes whenever the toast list does, so it must
    // not be an effect dependency: that re-fired this effect after every toast
    // and popped the same error forever. Toast once per failed attempt.
    const addToastRef = useRef(toastCtx?.addToast);
    addToastRef.current = toastCtx?.addToast;
    useEffect(() => {
        if (error) addToastRef.current?.(error, 'error');
    }, [error]);
    if (!enabled) return null;
    const recording = state === 'recording';
    const transcribing = state === 'transcribing';
    const downloading = transcribing && downloadPercent !== null;
    const label = recording ? 'Stop dictation'
        : downloading ? `Downloading speech model ${downloadPercent}%…`
        : transcribing ? 'Transcribing…' : 'Dictate';
    return (
        <>
        {active && <VoiceWaveform subscribe={subscribeLevels} frozen={!recording} testIdPrefix={testIdPrefix} />}
        <button
            type="button"
            disabled={(disabled && !recording) || transcribing}
            onClick={toggle}
            className={cn(
                'ctool shrink-0 inline-flex items-center justify-center gap-1 h-[22px] min-w-[22px] rounded-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb]/50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors',
                recording
                    ? 'text-[#5b4bdb] bg-[#e5f0fb] hover:bg-[#d6e8f8] dark:text-[#4fb3ff] dark:bg-[#0e3a5c] dark:hover:bg-[#124a75]'
                    : 'text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] hover:text-[#1e1e1e] dark:hover:text-[#cccccc]',
                className,
            )}
            data-testid={`${testIdPrefix}-voice-btn`}
            data-state={state}
            aria-label={label}
            aria-pressed={recording}
            title={error ?? `${label} (transcribed on this machine)`}
        >
            {transcribing ? (
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true" className="animate-spin">
                    <path d="M8 2a6 6 0 1 0 6 6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
            ) : (
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                    <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                </svg>
            )}
            {downloading && (
                <span className="text-[10px] tabular-nums pr-1" data-testid={`${testIdPrefix}-voice-download`}>{downloadPercent}%</span>
            )}
            {error && !recording && !transcribing && (
                <span className="sr-only" role="alert" data-testid={`${testIdPrefix}-voice-error`}>{error}</span>
            )}
        </button>
        </>
    );
}
