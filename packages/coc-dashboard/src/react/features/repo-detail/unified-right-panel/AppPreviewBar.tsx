import type { BrowserStreamApp } from '@plusplusoneplusplus/coc-shared/coc';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { tr } from '../../../../i18n';
import { nativeViewToolbarButton } from './NativeViewTab';
import type { ServerBrowserConnection } from './serverBrowser';

/** Output kept on screen; the server keeps less. */
const MOST_OUTPUT = 100_000;

const DOT: Record<BrowserStreamApp['status'], string> = {
    starting: 'bg-[#d29922] animate-pulse', running: 'bg-[#2da44e]', stopped: 'bg-[#8c8c8c]', failed: 'bg-[#cf222e]',
};

interface AppPreviewBarProps {
    connection: ServerBrowserConnection;
    viewId: string;
    app: BrowserStreamApp | null;
    onStart(): void;
}

/** The controls of a chat's app, above its page: what starts it, whether it runs, and what it said. */
export function AppPreviewBar({ connection, viewId, app, onStart }: AppPreviewBarProps) {
    const [typed, setTyped] = useState<string>();
    const [showOutput, setShowOutput] = useState(false);
    const [output, setOutput] = useState('');
    const pane = useRef<HTMLPreElement>(null);

    // Mounted anew on every connection, so the server hears of each viewer.
    useEffect(() => {
        const stop = connection.onMessage(message => {
            if (message.type === 'appOutput') setOutput(before => ((message.more ? before : '') + message.text).slice(-MOST_OUTPUT));
        });
        connection.send({ type: 'app', action: 'show', tab: viewId });
        return () => { stop(); connection.send({ type: 'app', action: 'hide' }); };
    }, [connection, viewId]);

    const status = app?.status ?? 'stopped';
    const live = status === 'starting' || status === 'running';
    // Until the page is there, the output is all there is to see.
    const outputShown = showOutput || (output !== '' && status !== 'running');
    useLayoutEffect(() => { if (outputShown && pane.current) pane.current.scrollTop = pane.current.scrollHeight; }, [outputShown, output]);

    const start = (command?: string) => {
        onStart();
        setTyped(undefined);
        connection.send({ type: 'app', action: 'start', tab: viewId, ...(command ? { command } : {}) });
    };
    const command = typed ?? app?.command ?? '';
    return (
        <>
            <form
                className="flex flex-shrink-0 items-center gap-2 border-b border-[#e5e5e5] px-3 py-1 text-xs dark:border-[#333]"
                data-testid="app-preview-bar"
                onSubmit={event => { event.preventDefault(); if (!live && command.trim()) start(command.trim()); }}
            >
                <span role="img" aria-label={tr(`repoDetail.app_${status}`)} title={tr(`repoDetail.app_${status}`)} className={`h-2 w-2 flex-shrink-0 rounded-full ${DOT[status]}`} />
                {live
                    ? <code className="min-w-0 flex-1 truncate" title={app?.command}>{app?.command}</code>
                    : (
                        <input
                            className="min-w-0 flex-1 rounded border border-[#e0e0e0] bg-white px-2 py-1 font-mono focus-visible:border-[#5b4bdb] focus-visible:outline-none dark:border-[#3c3c3c] dark:bg-[#1e1e1e]"
                            aria-label={tr('repoDetail.appCommand')}
                            placeholder="npm run dev -- --port {port}"
                            spellCheck={false}
                            autoFocus={!command}
                            value={command}
                            onChange={event => setTyped(event.target.value)}
                        />
                    )}
                {status === 'running' && (
                    <button type="button" className={nativeViewToolbarButton} aria-pressed={showOutput} onClick={() => setShowOutput(!showOutput)}>{tr('repoDetail.appOutput')}</button>
                )}
                {live
                    ? <>
                        <button type="button" className={nativeViewToolbarButton} onClick={() => start()}>{tr('repoDetail.appRestart')}</button>
                        <button type="button" className={nativeViewToolbarButton} onClick={() => connection.send({ type: 'app', action: 'stop' })}>{tr('repoDetail.stop')}</button>
                    </>
                    : <button type="submit" className={nativeViewToolbarButton} disabled={!command.trim()}>{tr('repoDetail.appRun')}</button>}
            </form>
            {!live && command.trim() === '' && (
                <p className="px-3 py-2 text-[11px] text-[#616161] dark:text-[#9d9d9d]">{tr('repoDetail.appCommandHelp')}</p>
            )}
            {status === 'failed' && app?.error && (
                <div role="alert" className="break-words px-3 py-1.5 text-[11px] text-[#a1260d] dark:text-[#f48771]">{app.error}</div>
            )}
            {outputShown && (
                <pre
                    ref={pane}
                    tabIndex={0}
                    aria-label={tr('repoDetail.appOutput')}
                    className={`m-0 min-h-0 overflow-auto whitespace-pre-wrap break-words bg-[#f8f8f8] px-3 py-2 font-mono text-[11px] dark:bg-[#181818] ${status === 'running' ? 'max-h-[40%] flex-shrink-0 border-b border-[#e5e5e5] dark:border-[#333]' : 'flex-1'}`}
                    data-testid="app-preview-output"
                >{output}</pre>
            )}
        </>
    );
}
