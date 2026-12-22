import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { BrowserStreamInput } from '@plusplusoneplusplus/coc-shared/coc';
import { isMacPlatform } from '../../../utils/composerKeyboardShortcuts';
import { browserKeyInput, browserModifiers } from './serverBrowserKeys';
import type { ServerBrowserConnection } from './serverBrowser';
import { tr } from '../../../../i18n';

const RESIZE_MS = 100;
const LINE_PX = 40;
const BUTTONS = ['left', 'middle', 'right'] as const;

/** One page of a server's browser, drawn from its frames. Mouse and keyboard go straight to the page. */
export function ServerBrowserView({ connection, tab, shown }: {
    connection: ServerBrowserConnection;
    tab: string;
    /** The view is on screen; nothing is streamed otherwise. */
    shown: boolean;
}) {
    const box = useRef<HTMLDivElement>(null);
    const canvas = useRef<HTMLCanvasElement>(null);
    const keyboard = useRef<HTMLTextAreaElement>(null);
    const mac = isMacPlatform();
    const [size, setSize] = useState<{ width: number; height: number } | null>(null);
    const [windowShown, setWindowShown] = useState(() => !document.hidden);

    useEffect(() => {
        const change = () => setWindowShown(!document.hidden);
        document.addEventListener('visibilitychange', change);
        return () => document.removeEventListener('visibilitychange', change);
    }, []);

    useEffect(() => {
        const node = box.current;
        if (!node) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const measure = () => {
            const width = Math.round(node.clientWidth);
            const height = Math.round(node.clientHeight);
            if (width > 0 && height > 0) setSize(old => old?.width === width && old.height === height ? old : { width, height });
        };
        measure();
        const observer = new ResizeObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(measure, RESIZE_MS);
        });
        observer.observe(node);
        return () => { clearTimeout(timer); observer.disconnect(); };
    }, []);

    useEffect(() => {
        if (!shown || !windowShown || !size) return;
        return connection.watch({
            tab, ...size, scale: window.devicePixelRatio || 1,
            draw: async jpeg => {
                const image = await createImageBitmap(jpeg);
                const target = canvas.current;
                if (target) {
                    if (target.width !== image.width || target.height !== image.height) {
                        target.width = image.width;
                        target.height = image.height;
                    }
                    target.getContext('2d')!.drawImage(image, 0, 0);
                }
                image.close();
            },
        });
    }, [connection, tab, shown, windowShown, size]);

    const send = useCallback((input: BrowserStreamInput) => connection.send({ type: 'input', tab, input }), [connection, tab]);

    /** At most one move and one wheel message per frame of this window. */
    const pending = useRef<{ move?: BrowserStreamInput; wheel?: Extract<BrowserStreamInput, { kind: 'wheel' }>; frame?: number }>({});
    const flush = useCallback(() => {
        const { move, wheel, frame } = pending.current;
        if (frame !== undefined) cancelAnimationFrame(frame);
        pending.current = {};
        if (move) send(move);
        if (wheel) send(wheel);
    }, [send]);
    const later = () => { pending.current.frame ??= requestAnimationFrame(flush); };
    useEffect(() => () => {
        if (pending.current.frame !== undefined) cancelAnimationFrame(pending.current.frame);
        pending.current = {};
    }, [send]);

    const place = (event: { clientX: number; clientY: number }) => {
        const rect = canvas.current!.getBoundingClientRect();
        return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
    };
    const mouse = (kind: 'move' | 'down' | 'up', event: ReactMouseEvent) => {
        const input: BrowserStreamInput = {
            kind: 'mouse', event: kind, ...place(event), ...browserModifiers(event, mac),
            // A drag reports the held button on every move.
            button: kind === 'move' ? event.buttons & 1 ? 'left' : 'none' : BUTTONS[event.button] ?? 'none',
            buttons: event.buttons, clicks: kind === 'move' ? 0 : event.detail,
        };
        if (kind === 'move') { pending.current.move = input; later(); return; }
        flush();
        send(input);
    };

    useEffect(() => {
        const node = canvas.current;
        if (!node) return;
        // React listens for wheel passively, so the panel would scroll as well.
        const onWheel = (event: WheelEvent) => {
            // Ctrl/Cmd+wheel zooms the app.
            if (event.ctrlKey || event.metaKey) return;
            event.preventDefault();
            const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PX : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? node.clientHeight : 1;
            const before = pending.current.wheel;
            pending.current.wheel = {
                kind: 'wheel', ...place(event), ...browserModifiers(event, mac),
                deltaX: (before?.deltaX ?? 0) + event.deltaX * unit, deltaY: (before?.deltaY ?? 0) + event.deltaY * unit,
            };
            later();
        };
        node.addEventListener('wheel', onWheel, { passive: false });
        return () => node.removeEventListener('wheel', onWheel);
    }, [mac, flush]);

    /** Pasted, composed and dictated text lands in the hidden field and moves on to the page. */
    const sendText = () => {
        const field = keyboard.current!;
        if (field.value) send({ kind: 'text', text: field.value });
        field.value = '';
    };
    const onKey = (event: React.KeyboardEvent) => {
        const input = browserKeyInput(event.nativeEvent, mac);
        if (!input) return;
        event.preventDefault();
        // The dashboard's own shortcuts must not run as well.
        event.stopPropagation();
        flush();
        send(input);
        // macOS reports no key-up while Cmd is held.
        if (mac && event.metaKey && input.event === 'down') send({ ...input, event: 'up' });
    };

    return (
        <div ref={box} className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-white focus-within:ring-1 focus-within:ring-inset focus-within:ring-[#5b4bdb]" data-testid="server-browser-view">
            <canvas
                ref={canvas}
                className="absolute inset-0 h-full w-full"
                onPointerDown={event => event.currentTarget.setPointerCapture?.(event.pointerId)}
                onMouseDown={event => {
                    // Keeps the focus on the keyboard field.
                    event.preventDefault();
                    keyboard.current?.focus({ preventScroll: true });
                    mouse('down', event);
                }}
                onMouseMove={event => mouse('move', event)}
                onMouseUp={event => mouse('up', event)}
                onContextMenu={event => event.preventDefault()}
                data-testid="server-browser-canvas"
            />
            <textarea
                ref={keyboard}
                aria-label={tr('repoDetail.page')}
                className="pointer-events-none absolute left-0 top-0 h-px w-px resize-none border-0 p-0 opacity-0"
                autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false}
                onKeyDown={onKey}
                onKeyUp={onKey}
                onInput={event => { if (!(event.nativeEvent as InputEvent).isComposing) sendText(); }}
                onCompositionEnd={sendText}
            />
        </div>
    );
}
