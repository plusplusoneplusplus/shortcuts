import type { BrowserPin, BrowserPinsCommand, BrowserPinsReport } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserControl } from './browser-control-engine';

export const BROWSER_PINS_TAG = 'coc-page-pins';
const BROWSER_PINS_WORLD = 'coc-page-pins';

/**
 * Draws saved comments' pins over the page. Injected into an isolated world of the top document; keep it
 * self-contained. Pins sit in a closed shadow root and are the only part that takes the pointer. Each call
 * replaces the set, finds each element again and answers what happened since the last call.
 */
function browserPins(command: BrowserPinsCommand): BrowserPinsReport {
    interface Drawn { pin: BrowserPin; look?: string; button: HTMLButtonElement; element?: Element }
    interface Layer { host: HTMLElement; root: ShadowRoot; drawn: Map<string, Drawn>; clicked: string[]; place(): void; dispose(): void }
    const scope = window as Window & { __cocPagePins?: Layer };
    let layer = scope.__cocPagePins;
    if (!command.pins.length) {
        const clicked = layer?.clicked ?? [];
        layer?.dispose();
        return { gone: [], clicked };
    }
    const squash = (value: string | null) => (value ?? '').replace(/\s+/g, '').toLowerCase();
    const find = (target: BrowserPin['target']): Element | undefined => {
        if (!('tag' in target)) return undefined;
        let root: Document | ShadowRoot = document;
        for (const host of target.shadowHosts) {
            let open: ShadowRoot | null | undefined;
            try { open = host ? root.querySelector(host)?.shadowRoot : null; } catch { open = null; }
            if (!open) return undefined;
            root = open;
        }
        let selected: Element | undefined;
        try {
            const matches = target.selector ? root.querySelectorAll(target.selector) : [];
            if (matches.length === 1 && matches[0].localName === target.tag) selected = matches[0];
        } catch { /* The saved selector is not valid here. */ }
        const text = squash(target.text);
        const sameText = (element: Element) => {
            const current = squash(element.textContent);
            // Saved text stops at 500 characters.
            return target.text.length >= 500 ? current.startsWith(text) : current === text;
        };
        if (!text || (selected && sameText(selected))) return selected;
        // The page changed around it: exactly one element with the same tag and text is it. Never guess.
        const same = Array.from(root.querySelectorAll(target.tag)).slice(0, 2000).filter(sameText);
        return same.length === 1 ? same[0] : selected;
    };
    if (!layer) {
        const host = document.createElement('coc-page-pins');
        const styles: Record<string, string> = {
            all: 'initial', position: 'fixed', left: '0', top: '0', width: '0', height: '0', overflow: 'visible',
            display: 'block', 'z-index': '2147483646', 'pointer-events': 'none', contain: 'layout style',
        };
        for (const [name, value] of Object.entries(styles)) host.style.setProperty(name, value, 'important');
        const root = host.attachShadow({ mode: 'closed' });
        const drawn: Layer['drawn'] = new Map();
        let frame = 0;
        const place = () => {
            for (const { pin, button, element } of drawn.values()) {
                let rect: { x: number; y: number; width: number; height: number } | undefined;
                if (!('tag' in pin.target)) rect = { ...pin.target, x: pin.target.x - window.scrollX, y: pin.target.y - window.scrollY };
                else if (element?.isConnected) rect = element.getBoundingClientRect();
                const shown = !!rect && rect.width > 0 && rect.height > 0
                    && rect.x + rect.width > 0 && rect.y + rect.height > 0 && rect.x < window.innerWidth && rect.y < window.innerHeight;
                button.style.display = shown ? 'block' : 'none';
                if (!shown) continue;
                // Mostly outside the corner, so the element itself stays clickable.
                button.style.left = `${Math.max(2, Math.min(rect!.x - 14, window.innerWidth - 26))}px`;
                button.style.top = `${Math.max(2, Math.min(rect!.y - 14, window.innerHeight - 26))}px`;
            }
        };
        const queue = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; place(); }); };
        window.addEventListener('scroll', queue, { capture: true, passive: true });
        window.addEventListener('resize', queue, { passive: true });
        layer = {
            host, root, drawn, clicked: [], place,
            dispose() {
                window.removeEventListener('scroll', queue, true);
                window.removeEventListener('resize', queue);
                cancelAnimationFrame(frame);
                host.remove();
                delete scope.__cocPagePins;
            },
        };
        scope.__cocPagePins = layer;
    }
    const state = layer;
    if (!state.host.isConnected) (document.documentElement ?? document).appendChild(state.host);
    const keep = new Set(command.pins.map(pin => pin.id));
    for (const [id, { button }] of state.drawn) if (!keep.has(id)) { button.remove(); state.drawn.delete(id); }
    for (const pin of command.pins) {
        let item = state.drawn.get(pin.id);
        if (!item) {
            const button = document.createElement('button');
            button.type = 'button';
            button.addEventListener('click', event => {
                event.preventDefault();
                event.stopPropagation();
                // The page can synthesize events, never trusted ones.
                if (event.isTrusted && state.clicked.length < 32) state.clicked.push(pin.id);
            });
            state.root.appendChild(button);
            item = { pin, button };
            state.drawn.set(pin.id, item);
        }
        item.pin = pin;
        if (!item.element?.isConnected) item.element = find(pin.target);
        // Styling an unchanged pin again would repaint, and so stream, the page.
        const look = `${pin.number} ${pin.state} ${pin.active === true}`;
        if (item.look === look) continue;
        item.look = look;
        item.button.textContent = pin.state === 'fixed' ? '✓' : String(pin.number);
        item.button.setAttribute('aria-label', `Comment ${pin.number}`);
        Object.assign(item.button.style, {
            // Inherit, so hiding the host for a screenshot hides the pins.
            all: 'initial', visibility: 'inherit', position: 'fixed', boxSizing: 'border-box', minWidth: '24px', height: '24px', padding: '0 5px',
            border: '2px solid #ffffff', borderRadius: '12px', background: pin.state === 'fixed' ? '#1a7f4b' : '#5b4bdb',
            color: '#ffffff', font: '600 11px/20px system-ui, sans-serif', textAlign: 'center', cursor: 'pointer', pointerEvents: 'auto',
            boxShadow: pin.active ? '0 0 0 3px rgba(91,75,219,0.45)' : '0 1px 4px rgba(0,0,0,0.35)', zIndex: pin.active ? '1' : '0',
        });
    }
    const reveal = command.reveal ? state.drawn.get(command.reveal) : undefined;
    if (reveal?.element) reveal.element.scrollIntoView({ block: 'center', inline: 'nearest' });
    else if (reveal && !('tag' in reveal.pin.target)) {
        window.scrollTo({ left: window.scrollX, top: Math.max(0, reveal.pin.target.y - window.innerHeight / 2) });
    }
    state.place();
    return {
        gone: [...state.drawn.values()].filter(item => 'tag' in item.pin.target && !item.element).map(item => item.pin.id),
        clicked: state.clicked.splice(0),
    };
}

export function buildBrowserPinsExpression(command: BrowserPinsCommand): string {
    return `(${browserPins.toString()})(${JSON.stringify(command)})`;
}

/** Hides or shows the pins, e.g. around an agent's screenshot. True when there are any. */
export function buildBrowserPinsVisibilityExpression(visible: boolean): string {
    return `(() => { const host = document.querySelector(${JSON.stringify(BROWSER_PINS_TAG)});`
        + ` host?.style.setProperty('visibility', ${JSON.stringify(visible ? 'visible' : 'hidden')}, 'important'); return !!host; })()`;
}

/** The command is serialized into the page as data; this only bounds it. */
export function isValidPinsCommand(value: unknown): value is BrowserPinsCommand {
    const command = value as BrowserPinsCommand | undefined;
    const pin = (item: BrowserPin) => typeof item?.id === 'string' && item.id.length <= 128 && Number.isSafeInteger(item.number)
        && ['open', 'sent', 'fixed'].includes(item.state) && !!item.target && typeof item.target === 'object'
        && ('tag' in item.target ? typeof item.target.tag === 'string' && typeof item.target.text === 'string' && Array.isArray(item.target.shadowHosts)
            : [item.target.x, item.target.y, item.target.width, item.target.height].every(Number.isFinite));
    return !!command && Array.isArray(command.pins) && command.pins.length <= 500 && command.pins.every(pin)
        && (command.reveal === undefined || typeof command.reveal === 'string');
}

/** Each control's isolated world in the document it last drew on. */
const contexts = new WeakMap<BrowserControl, number>();

/** Draw `command.pins` on the control's top document. */
export async function showBrowserPins(control: BrowserControl, command: BrowserPinsCommand): Promise<BrowserPinsReport> {
    const none = { gone: [], clicked: [] };
    const draw = async (context: number) => {
        const reply = await control.evaluate(buildBrowserPinsExpression(command), { context });
        if (reply.exception !== undefined) throw new Error('Page pins failed to draw.');
        const known = new Set(command.pins.map(pin => pin.id));
        const ids = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && known.has(id)) : []);
        const report = reply.value as BrowserPinsReport | undefined;
        return { gone: ids(report?.gone), clicked: ids(report?.clicked) };
    };
    const previous = contexts.get(control);
    if (previous !== undefined) {
        try { return await draw(previous); } catch { contexts.delete(control); }
    }
    if (!command.pins.length) return none;
    const { frame } = await control.frameTree();
    if (typeof frame?.id !== 'string') return none;
    const context = await control.createIsolatedWorld(frame.id, BROWSER_PINS_WORLD);
    contexts.set(control, context);
    return draw(context);
}
