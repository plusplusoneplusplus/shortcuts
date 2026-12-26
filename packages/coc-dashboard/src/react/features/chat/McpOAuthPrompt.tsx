/** McpOAuthPrompt — inline OAuth prompt shown in the conversation when an MCP server needs authorization. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { McpAuthStatus } from '@plusplusoneplusplus/coc-api';
import type { McpOAuthPromptAuth, useChatMcpOAuthPrompts } from './hooks/useChatMcpOAuthPrompts';
import type { McpOAuthPromptData } from './hooks/useChatSSE';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export type McpOAuthPromptStatus = 'waiting' | 'authorizing' | 'completed' | 'failed';

export interface McpOAuthPromptProps {
    data: McpOAuthPromptData;
    auth: McpOAuthPromptAuth;
    onDismiss: (requestId: string) => void;
    /** Called when OAuth flow completes successfully. */
    onCompleted?: (requestId: string) => void;
    /** Called when OAuth flow fails or times out. */
    onFailed?: (requestId: string) => void;
}

const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 10 * 60 * 1_000; // 10 min max wait

export function McpOAuthPrompt({ data, auth, onDismiss, onCompleted, onFailed }: McpOAuthPromptProps) {
    const [status, setStatus] = useState<McpOAuthPromptStatus>('waiting');
    const [errorMessage, setErrorMessage] = useState<string | undefined>();
    const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const mountedRef = useRef(true);
    const activeRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; activeRef.current = false; };
    }, []);

    const stopPolling = useCallback(() => {
        if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
        if (timeoutRef.current) { clearTimeout(timeoutRef.current); timeoutRef.current = null; }
    }, []);

    const handleAuthorize = useCallback(() => {
        if (!mountedRef.current || !activeRef.current) return;
        stopPolling();
        // Open the auth URL in a new tab
        if (data.authorizationUrl) {
            window.open(data.authorizationUrl, '_blank', 'noopener,noreferrer');
        }
        setStatus('authorizing');

        // Start polling for completion
        const poll = setInterval(async () => {
            try {
                const entry = await auth.get(data.requestId);
                if (!mountedRef.current || !activeRef.current) return;
                if (entry?.status === McpAuthStatus.COMPLETED) {
                    stopPolling();
                    activeRef.current = false;
                    setStatus('completed');
                    // Dispatch only while this exact card is active. Dismissal never retries.
                    void auth.completeAndRetry(data.requestId).catch(() => {});
                    onCompleted?.(data.requestId);
                } else if (entry?.status === McpAuthStatus.FAILED) {
                    stopPolling();
                    activeRef.current = false;
                    setStatus('failed');
                    setErrorMessage(entry.error || tr('chat.authorizationFailed'));
                    onFailed?.(data.requestId);
                }
            } catch {
                // Network error — keep polling
            }
        }, POLL_INTERVAL_MS);
        pollRef.current = poll;

        // Timeout after max wait
        timeoutRef.current = setTimeout(() => {
            if (!mountedRef.current || !activeRef.current) return;
            activeRef.current = false;
            stopPolling();
            setStatus('failed');
            setErrorMessage(tr('chat.authorizationTimedOut'));
            onFailed?.(data.requestId);
        }, POLL_TIMEOUT_MS);
    }, [data, auth, onCompleted, onFailed, stopPolling]);

    const handleDismiss = () => {
        activeRef.current = false;
        stopPolling();
        onDismiss(data.requestId);
    };

    // Auto-open auth URL on mount if available
    useEffect(() => {
        activeRef.current = true;
        if (data.authorizationUrl && status === 'waiting') {
            handleAuthorize();
        }
        return stopPolling;
    }, []); // eslint-disable-line react-hooks/exhaustive-deps

    return (
        <div
            data-testid="mcp-oauth-prompt"
            className="my-3 mx-2 p-4 rounded-lg border border-amber-300/40 dark:border-amber-500/30 bg-amber-50/50 dark:bg-amber-900/10"
        >
            <div className="flex items-start gap-3">
                <span className="text-xl flex-shrink-0" aria-hidden="true">🔐</span>
                <div className="flex-1 min-w-0 break-words">
                    {status === 'waiting' && (
                        <>
                            <p className="text-sm font-medium text-gh-ink dark:text-[#e6edf3]">
                                <Tr k="chat.serverNameRequiresAuthentication" vars={{ serverName: data.serverName }} tags={{ b: <strong /> }} /></p>
                            <p className="text-xs text-gh-ink-soft dark:text-gh-ink-dark-soft mt-1">
                                {tr('chat.authorizeAccessToContinueUsingThis')}
                            </p>
                            {data.authorizationUrl ? (
                                <button
                                    onClick={handleAuthorize}
                                    className="mt-3 px-3 py-1.5 text-xs font-medium rounded-md bg-accent text-white hover:bg-accent-strong transition-colors"
                                >
                                    {tr('chat.authorizeInBrowser')}
                                </button>
                            ) : (
                                <p className="text-xs text-gh-ink-soft dark:text-gh-ink-dark-soft mt-2 italic">
                                    {tr('chat.pleaseAuthenticateWithServerNameAtServerUrl', { serverName: data.serverName, serverUrl: data.serverUrl })}
                                </p>
                            )}
                        </>
                    )}

                    {status === 'authorizing' && (
                        <>
                            <p className="text-sm font-medium text-gh-ink dark:text-[#e6edf3]">
                                {tr('chat.waitingForServerNameAuthorization', { serverName: data.serverName })}
                            </p>
                            <p className="text-xs text-gh-ink-soft dark:text-gh-ink-dark-soft mt-1">
                                {tr('chat.completeTheSignInInYour')}
                            </p>
                            {data.authorizationUrl && (
                                <a
                                    href={data.authorizationUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-xs text-accent hover:underline mt-2 inline-block"
                                >
                                    {tr('chat.openAuthorizationPageAgain')}
                                </a>
                            )}
                            <div className="mt-2 flex items-center gap-2">
                                <div className="w-3 h-3 border-2 border-accent border-t-transparent rounded-full animate-spin" />
                                <span className="text-xs text-gh-ink-soft dark:text-gh-ink-dark-soft">{tr('chat.polling')}</span>
                            </div>
                        </>
                    )}

                    {status === 'completed' && (
                        <p className="text-sm font-medium text-green-700 dark:text-green-400">
                            {tr('chat.authorizedRetrying')}
                        </p>
                    )}

                    {status === 'failed' && (
                        <>
                            <p className="text-sm font-medium text-red-700 dark:text-red-400">
                                {tr('chat.authorizationFailed')}
                            </p>
                            {errorMessage && (
                                <p className="text-xs text-red-600 dark:text-red-400 mt-1">{errorMessage}</p>
                            )}
                            {data.authorizationUrl && (
                                <button
                                    onClick={() => { activeRef.current = true; setStatus('waiting'); setErrorMessage(undefined); handleAuthorize(); }}
                                    className="mt-2 px-3 py-1.5 text-xs font-medium rounded-md bg-accent text-white hover:bg-accent-strong transition-colors"
                                >
                                    {tr('chat.tryAgain')}
                                </button>
                            )}
                        </>
                    )}
                    <button type="button" onClick={handleDismiss}
                        aria-label={tr('chat.dismissAuthenticationRequestForServerName', { serverName: data.serverName })}
                        className="mt-2 min-h-8 px-2 text-xs rounded text-gh-ink-soft dark:text-gh-ink-dark-soft hover:underline focus-visible:outline focus-visible:outline-2">
                        {tr('common.dismiss')}
                    </button>
                </div>
            </div>
        </div>
    );
}

/** Bulk dismissal captures only the requests currently visible in this owner. */
export function McpOAuthPrompts({ controls }: { controls: ReturnType<typeof useChatMcpOAuthPrompts> }) {
    if (controls.prompts.length === 0 && !controls.cancellationFailed) return null;
    return <section aria-label={tr('chat.mcpAuthenticationRequests')}>
        {controls.prompts.length > 1 && <div className="mx-2 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-gh-ink-soft dark:text-gh-ink-dark-soft">{tr('chat.mcpAuthentication')}</span>
            <button type="button" onClick={() => controls.dismiss(controls.prompts.map(p => p.requestId))}
                aria-label={tr('chat.dismissAllMcpAuthenticationRequestsShown')}
                className="min-h-8 px-2 text-xs rounded text-gh-ink-soft dark:text-gh-ink-dark-soft hover:underline focus-visible:outline focus-visible:outline-2">
                {tr('chat.dismissAllCount', { count: controls.prompts.length })}
            </button>
        </div>}
        {controls.prompts.map(data => <McpOAuthPrompt key={data.requestId} data={data}
            auth={controls.auth} onCompleted={controls.remove} onFailed={controls.remove}
            onDismiss={id => controls.dismiss([id])} />)}
        {controls.cancellationFailed && <div role="alert" className="mx-2 text-xs text-red-700 dark:text-red-400">
            {tr('chat.aDismissedAuthenticationRequestCouldNot')}
            <button type="button" className="min-h-8 px-2 underline" onClick={controls.retryDismissal}>{tr('chat.retryDismissal')}</button>
        </div>}
    </section>;
}
