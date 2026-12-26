/**
 * The language server's status, next to the file it answers for.
 *
 * Small on purpose: an editor badge, not a panel. It says which server is behind this document and what it is doing,
 * and it offers the one action a user can take from here — restart the server without restarting CoC.
 *
 * The wording and the decision to offer a retry both come from `describeLanguageStatus`, so this file only renders.
 */

import React, { useState } from 'react';
import type { LanguageDocumentSnapshot } from './documentStore';
import { describeLanguageStatus, type LanguageStatusTone } from './languageStatus';
import { tr } from '../../../i18n';
import { copyText } from '../../utils/format';

export interface LanguageStatusBadgeProps {
    snapshot: LanguageDocumentSnapshot | null;
    /** Restarts the server behind this document. */
    onRestart: () => void;
    variant?: 'default' | 'corner';
    /**
     * One-click install for a server that is not installed. Shown only when
     * the host can install it; a successful install is followed by a restart.
     */
    install?: { installable: boolean; installing: boolean; error: string | null; install: () => Promise<boolean> };
}

const DOT_CLASS: Record<LanguageStatusTone, string> = {
    ready: 'bg-[#4ec9b0]',
    pending: 'bg-accent animate-pulse',
    warning: 'bg-[#f59e0b]',
    error: 'bg-danger dark:bg-danger-dark',
};

const CORNER_OPACITY_CLASS: Record<LanguageStatusTone, string> = {
    ready: 'opacity-[0.55] hover:opacity-100 focus-within:opacity-100',
    pending: 'opacity-100',
    warning: 'opacity-100',
    error: 'opacity-100',
};

export function LanguageStatusBadge({
    snapshot,
    onRestart,
    variant = 'default',
    install,
}: LanguageStatusBadgeProps): React.ReactElement {
    const status = describeLanguageStatus(snapshot);
    const isCorner = variant === 'corner';
    const [open, setOpen] = useState(false);
    const showDetails = status.tone === 'error';
    const isRetry = snapshot?.status === 'unavailable' || showDetails;
    const offerInstall = showDetails && snapshot?.state?.status === 'unavailable' && install?.installable === true;

    return (
        <span className="relative inline-flex pointer-events-auto">
            <span
                className={[
                    'flex items-center gap-1 text-[10px] text-ink-faint',
                    isCorner
                        ? `min-w-0 max-w-full rounded bg-white/85 dark:bg-page-dark/85 backdrop-blur-sm shadow-sm px-1.5 py-0.5 transition-opacity ${CORNER_OPACITY_CLASS[status.tone]}`
                        : '',
                ].join(' ')}
                title={status.title}
                data-testid="language-status"
                data-tone={status.tone}
            >
                <button
                    type="button"
                    className="tap-target flex min-w-0 items-center gap-1"
                    onClick={() => showDetails && setOpen(value => !value)}
                    aria-expanded={showDetails ? open : undefined}
                    data-testid="language-status-summary"
                >
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${DOT_CLASS[status.tone]}`} aria-hidden="true" />
                    <span className={isCorner ? 'min-w-0 truncate' : undefined} data-testid="language-status-label">
                        {status.label}
                    </span>
                </button>
                {status.canRestart && (
                    <button
                        type="button"
                        className="tap-target flex-shrink-0 px-1 rounded text-ink-faint hover:text-ink dark:hover:text-ink-dark hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-50 transition-colors"
                        onClick={onRestart}
                        disabled={status.busy}
                        title={tr('languageServers.restartTheLanguageServer')}
                        data-testid="language-restart-btn"
                    >
                        {isRetry ? tr('common.retry') : tr('languageServers.restart')}
                    </button>
                )}
            </span>
            {showDetails && open && (
                <span
                    className="absolute bottom-full right-0 mb-1 w-72 rounded border border-line dark:border-line-dark bg-white dark:bg-panel-dark p-2 text-xs text-ink dark:text-ink-dark shadow-lg"
                    data-testid="language-status-details"
                >
                    <strong className="block mb-1">{status.label}</strong>
                    {status.runtime && <span className="block text-ink-faint mb-1">{status.runtime}</span>}
                    {status.detail && <span className="block mb-2">{status.detail}</span>}
                    {offerInstall && install && (
                        <span className="block mb-2">
                            <button
                                type="button"
                                className="px-2 py-0.5 rounded border border-accent text-accent hover:bg-accent hover:text-white disabled:opacity-50"
                                disabled={install.installing}
                                onClick={() => { void install.install().then(ok => { if (ok) onRestart(); }); }}
                                data-testid="language-install-btn"
                            >
                                {install.installing ? tr('languageServers.installingThisCanTakeAFew') : tr('languageServers.install')}
                            </button>
                            {install.error && (
                                <span className="block mt-1 whitespace-pre-wrap text-danger dark:text-danger-dark" data-testid="language-install-error">{install.error}</span>
                            )}
                        </span>
                    )}
                    {status.recoveryCommand && (
                        <span className="block">
                            <code className="block rounded bg-black/5 dark:bg-white/10 px-1.5 py-1 mb-1">{status.recoveryCommand}</code>
                            <button
                                type="button"
                                className="text-accent hover:underline"
                                onClick={() => { void copyText(status.recoveryCommand!); }}
                                data-testid="language-copy-recovery"
                            >
                                {tr('languageServers.copyCommand')}
                            </button>
                        </span>
                    )}
                </span>
            )}
        </span>
    );
}
