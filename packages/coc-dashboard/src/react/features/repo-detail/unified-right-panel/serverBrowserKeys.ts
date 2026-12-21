import type { BrowserStreamInput, BrowserStreamModifiers } from '@plusplusoneplusplus/coc-shared/coc';

type KeyInput = Extract<BrowserStreamInput, { kind: 'key' }>;
type ModifierState = Pick<KeyboardEvent, 'altKey' | 'shiftKey' | 'ctrlKey' | 'metaKey'>;

/** Shortcuts that stay with the app: tabs, windows, zoom, search, settings, and the viewer's own clipboard. */
const APP_KEYS = new Set(['t', 'w', 'n', 'q', 'h', 'm', 'k', 'p', 'l', 'r', 'c', 'x', 'v', ',', '+', '-', '=', 'tab', ...'0123456789']);

export function browserModifiers(event: ModifierState, mac: boolean): BrowserStreamModifiers {
    return {
        ...(event.altKey ? { alt: true } : {}),
        ...(event.shiftKey ? { shift: true } : {}),
        ...((mac ? event.metaKey : event.ctrlKey) ? { primary: true } : {}),
        ...(mac && event.ctrlKey ? { control: true } : {}),
    };
}

/** The input for a key press inside a streamed page, or null when it belongs to the app or to text composition. */
export function browserKeyInput(event: ModifierState & Pick<KeyboardEvent, 'type' | 'key' | 'code' | 'keyCode' | 'repeat' | 'isComposing'>, mac: boolean): KeyInput | null {
    const { key } = event;
    if (event.isComposing || key === 'Process' || key === 'Dead' || key === 'Unidentified') return null;
    if (key === 'Meta' || key === 'Control') return null;
    const modifiers = browserModifiers(event, mac);
    if (modifiers.primary && APP_KEYS.has(key.toLowerCase())) return null;
    // macOS opens its character viewer with this.
    if (modifiers.primary && modifiers.control) return null;
    // AltGr reports Ctrl+Alt on Windows; the character is what was meant.
    const altGr = !mac && event.ctrlKey && event.altKey && [...key].length === 1;
    return {
        kind: 'key', event: event.type === 'keyup' ? 'up' : 'down', key, code: event.code, keyCode: event.keyCode,
        ...(event.repeat ? { repeat: true } : {}), ...(altGr ? {} : modifiers),
    };
}
