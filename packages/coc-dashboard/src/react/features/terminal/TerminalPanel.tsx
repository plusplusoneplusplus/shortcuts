/** Single-terminal component. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';

import { useTerminalWebSocket } from './hooks/useTerminalWebSocket';
import {
    buildTerminalContextMenuItems,
    useTerminalClipboard,
    type TerminalKeyEventLike,
} from './hooks/useTerminalClipboard';
import { useDesktopTerminalCopy } from './hooks/useDesktopTerminalCopy';
import { ContextMenu } from '../../tasks/comments/ContextMenu';
import { detectDarkMode } from '../../utils/theme';
import { isLoopbackUrl } from '../../utils/isLoopbackUrl';
import { tr } from '../../../i18n';
import type { ITheme } from '@xterm/xterm';
import type { TerminalSessionInfo } from './hooks/useTerminalWebSocket';

export interface TerminalPanelProps {
    sessionId: string;
    serverSessionId?: string;
    connectionMode?: 'create' | 'attach';
    workspaceId: string;
    routingRef?: string | null;
    focusRequest?: number;
    isActive: boolean;
    /**
     * Attached to an exited session: the replayed scrollback is still rendered, but keystrokes go nowhere — the
     * server rejects input for a tombstone, so swallowing it here avoids a stream of terminal-errors.
     */
    readOnly?: boolean;
    /** Restart an exited session through the owning view's manual lifecycle. */
    onRestart?: () => void;
    onExit?: (code: number) => void;
    onTitleChange?: (title: string) => void;
    onServerSessionCreated?: (session: TerminalSessionInfo) => void;
    onConnected?: () => void;
}

const DARK_THEME: ITheme = {
    background: '#1e1e1e',
    foreground: '#d4d4d4',
    cursor: '#d4d4d4',
    cursorAccent: '#1e1e1e',
    selectionBackground: '#264f78',
    selectionForeground: '#ffffff',
    black: '#1e1e1e',
    red: '#f44747',
    green: '#6a9955',
    yellow: '#d7ba7d',
    blue: '#569cd6',
    magenta: '#c586c0',
    cyan: '#4ec9b0',
    white: '#d4d4d4',
    brightBlack: '#808080',
    brightRed: '#f44747',
    brightGreen: '#6a9955',
    brightYellow: '#d7ba7d',
    brightBlue: '#569cd6',
    brightMagenta: '#c586c0',
    brightCyan: '#4ec9b0',
    brightWhite: '#ffffff',
};

const LIGHT_THEME: ITheme = {
    background: '#ffffff',
    foreground: '#1e1e1e',
    cursor: '#1e1e1e',
    cursorAccent: '#ffffff',
    selectionBackground: '#add6ff',
    selectionForeground: '#000000',
    black: '#1e1e1e',
    red: '#cd3131',
    green: '#008000',
    yellow: '#795e26',
    blue: '#0451a5',
    magenta: '#bc05bc',
    cyan: '#0598bc',
    white: '#d4d4d4',
    brightBlack: '#808080',
    brightRed: '#cd3131',
    brightGreen: '#008000',
    brightYellow: '#795e26',
    brightBlue: '#0451a5',
    brightMagenta: '#bc05bc',
    brightCyan: '#0598bc',
    brightWhite: '#ffffff',
};

export function TerminalPanel({
    sessionId,
    serverSessionId,
    connectionMode = 'create',
    workspaceId,
    routingRef,
    focusRequest = 0,
    isActive,
    readOnly = false,
    onRestart,
    onExit,
    onTitleChange,
    onServerSessionCreated,
    onConnected,
}: TerminalPanelProps) {
    const termRef = useRef<HTMLDivElement>(null);
    const xtermRef = useRef<Terminal | null>(null);
    const fitAddonRef = useRef<FitAddon | null>(null);
    const attachSessionId = connectionMode === 'attach' ? serverSessionId : undefined;

    const { connect, disconnect, sendInput, sendResize, initialConnectionFailed } = useTerminalWebSocket({
        routingRef,
        onConnect: onConnected,
        onMessage: (msg) => {
            const term = xtermRef.current;
            if (!term) return;

            switch (msg.type) {
                case 'terminal-created':
                    onServerSessionCreated?.(msg.session);
                    break;
                case 'terminal-replay':
                    // Server-side scrollback for a session we just attached to. Arrives before any live output, so
                    // writing it straight in restores the screen exactly as it was.
                    if (msg.truncated) {
                        term.write('\x1b[90m[scrollback truncated]\x1b[0m\r\n');
                    }
                    term.write(msg.data);
                    break;
                case 'terminal-output':
                    term.write(msg.data);
                    break;
                case 'terminal-exit':
                    term.write('\r\n\x1b[90m[Process exited]\x1b[0m\r\n');
                    onExit?.(msg.exitCode);
                    break;
                case 'terminal-error':
                    term.write(`\r\n\x1b[31m[Error: ${msg.message}]\x1b[0m\r\n`);
                    break;
                case 'terminal-notice':
                    // Client-side status line (AC-07 reattach fallback) — dim,
                    // not red, because nothing actually failed for the user.
                    term.write(`\r\n\x1b[90m[${msg.message}]\x1b[0m\r\n`);
                    break;
            }
        },
    });

    const getTerminal = useCallback(() => xtermRef.current, []);
    const clipboard = useTerminalClipboard({ getTerminal, sendInput });

    // The key handler is attached once on mount, so route it through a ref to
    // always reach the current closure over `sendInput`.
    const keyHandlerRef = useRef(clipboard.handleKeyEvent);
    keyHandlerRef.current = clipboard.handleKeyEvent;

    // Desktop Edit ▸ Copy (macOS Cmd+C): claim the copy only while this terminal holds focus — xterm's hidden
    // textarea lives inside the container — and only when something is actually selected, so an ordinary text field
    // elsewhere still falls back to the native copy.
    useDesktopTerminalCopy(useCallback(() => {
        const container = termRef.current;
        if (!container || !container.contains(document.activeElement)) return false;
        if (!clipboard.hasSelection()) return false;
        void clipboard.copySelection();
        return true;
    }, [clipboard]));

    const [menu, setMenu] = useState<{ x: number; y: number; hasSelection: boolean } | null>(null);

    const handleContextMenu = useCallback((event: React.MouseEvent) => {
        // Suppress the browser menu so the terminal owns right-click.
        event.preventDefault();
        setMenu({ x: event.clientX, y: event.clientY, hasSelection: clipboard.hasSelection() });
    }, [clipboard]);

    const closeMenu = useCallback(() => setMenu(null), []);
    const unavailableAtAddress = initialConnectionFailed && !isLoopbackUrl(window.location.origin);

    // Initialize xterm.js once on mount
    useEffect(() => {
        if (!termRef.current) return;

        const term = new Terminal({
            cursorBlink: true,
            fontSize: 14,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
            theme: detectDarkMode() ? DARK_THEME : LIGHT_THEME,
            allowProposedApi: true,
            // Match the ~10,000-line server-side scrollback cap so a replayed
            // buffer is not immediately clipped by xterm's 1,000-line default.
            scrollback: 10000,
        });

        const fitAddon = new FitAddon();
        term.loadAddon(fitAddon);
        term.loadAddon(new WebLinksAddon());
        term.attachCustomKeyEventHandler((event) =>
            keyHandlerRef.current(event as TerminalKeyEventLike),
        );
        const container = termRef.current;
        // Capture before xterm's textarea/element handlers. Native keyboard and Electron Edit menu paste both arrive
        // here; cancel DOM insertion and all parallel handlers, then let xterm normalize/bracket plain text.
        const handlePaste = (event: ClipboardEvent) => {
            if (!container.contains(document.activeElement)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            const text = event.clipboardData?.getData('text/plain');
            if (text) term.paste(text);
        };
        container.addEventListener('paste', handlePaste, true);
        term.open(container);
        fitAddon.fit();

        xtermRef.current = term;
        fitAddonRef.current = fitAddon;

        return () => {
            container.removeEventListener('paste', handlePaste, true);
            xtermRef.current = null;
            term.dispose();
        };
    }, []);

    // Theme sync — MutationObserver on <html> class changes
    useEffect(() => {
        const term = xtermRef.current;
        if (!term) return;

        const applyTheme = () => {
            term.options.theme = detectDarkMode() ? DARK_THEME : LIGHT_THEME;
        };

        applyTheme();

        const observer = new MutationObserver(applyTheme);
        observer.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class'],
        });

        return () => observer.disconnect();
    }, []);

    // Connect to WebSocket on mount
    useEffect(() => {
        if (!termRef.current || !fitAddonRef.current) return;
        if (connectionMode === 'attach' && !attachSessionId) {
            console.error('Cannot attach terminal without a server session id');
            return;
        }
        const fitAddon = fitAddonRef.current;
        fitAddon.fit();
        const { cols, rows } = xtermRef.current!;
        if (attachSessionId) {
            connect(workspaceId, cols, rows, { mode: 'attach', sessionId: attachSessionId });
        } else {
            connect(workspaceId, cols, rows, { mode: 'create' });
        }
        return () => disconnect();
    }, [workspaceId, connectionMode, attachSessionId, connect, disconnect]);

    // User input → WebSocket
    useEffect(() => {
        const term = xtermRef.current;
        if (!term) return;

        term.options.disableStdin = readOnly;
        if (readOnly) return;

        const disposable = term.onData((data) => {
            sendInput(data);
        });

        return () => disposable.dispose();
    }, [sendInput, readOnly]);

    // Resize handling — ResizeObserver on container
    useEffect(() => {
        const container = termRef.current;
        const fitAddon = fitAddonRef.current;
        if (!container || !fitAddon) return;

        const observer = new ResizeObserver(() => {
            if (container.offsetParent !== null) {
                fitAddon.fit();
                const term = xtermRef.current;
                if (term) {
                    sendResize(term.cols, term.rows);
                }
            }
        });

        observer.observe(container);
        return () => observer.disconnect();
    }, [sendResize]);

    // Re-fit when isActive becomes true (display:none → visible)
    useEffect(() => {
        if (isActive && fitAddonRef.current && termRef.current) {
            const timer = setTimeout(() => {
                fitAddonRef.current?.fit();
                const term = xtermRef.current;
                if (term) sendResize(term.cols, term.rows);
            }, 50);
            return () => clearTimeout(timer);
        }
    }, [isActive, sendResize]);

    useEffect(() => {
        if (!isActive || !focusRequest) {
            return;
        }
        const timer = setTimeout(() => xtermRef.current?.focus(), 50);
        return () => clearTimeout(timer);
    }, [isActive, focusRequest]);

    return (
        <>
            <div className="relative h-full w-full">
                <div
                    ref={termRef}
                    className="h-full w-full"
                    style={{ visibility: unavailableAtAddress ? 'hidden' : undefined }}
                    data-testid={`terminal-panel-${sessionId}`}
                    onContextMenu={handleContextMenu}
                    onKeyDownCapture={(event) => {
                        // Listen to keys, not xterm data: pasted newlines are input,
                        // and disableStdin keeps exited terminals read-only.
                        if (!readOnly || !isActive || !onRestart || event.key !== 'Enter'
                            || !event.currentTarget.contains(document.activeElement)) {
                            return;
                        }
                        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
                            || event.nativeEvent.isComposing) {
                            return;
                        }
                        event.preventDefault();
                        event.stopPropagation();
                        if (!event.repeat) {
                            onRestart();
                        }
                    }}
                />
                {unavailableAtAddress && (
                    <div
                        role="status"
                        className="absolute inset-0 flex items-center justify-center bg-white px-4 text-center text-sm text-gray-500 dark:bg-[#1e1e1e] dark:text-gray-400"
                        data-testid="terminal-unavailable-at-address"
                    >
                        {tr('terminal.terminalUnavailableAtAddress')}
                    </div>
                )}
            </div>
            {menu && (
                <ContextMenu
                    position={{ x: menu.x, y: menu.y }}
                    items={buildTerminalContextMenuItems(clipboard, { hasSelection: menu.hasSelection })}
                    onClose={closeMenu}
                />
            )}
        </>
    );
}
