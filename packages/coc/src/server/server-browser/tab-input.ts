import type { BrowserStreamInput, BrowserStreamModifiers } from '@plusplusoneplusplus/coc-shared/coc';

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

function modifierBits({ alt, control, primary, shift }: BrowserStreamModifiers, platform: NodeJS.Platform): number {
    return (alt ? ALT : 0) | (shift ? SHIFT : 0) | (control ? CTRL : 0) | (primary ? platform === 'darwin' ? META : CTRL : 0);
}

/** Editing shortcuts are the browser's own on every platform; a synthetic key press does not run them everywhere. */
function editingCommand(key: string, shift: boolean): string | undefined {
    switch (key.toLowerCase()) {
        case 'a': return 'selectAll';
        case 'z': return shift ? 'redo' : 'undo';
        case 'y': return 'redo';
        default: return undefined;
    }
}

/** The CDP call that plays one viewer input into a page of this size. */
export function browserInputCall(input: BrowserStreamInput, size: { width: number; height: number }, platform: NodeJS.Platform = process.platform): [method: string, params: Record<string, unknown>] {
    const modifiers = modifierBits(input, platform);
    switch (input.kind) {
        case 'mouse': return ['Input.dispatchMouseEvent', {
            type: input.event === 'move' ? 'mouseMoved' : input.event === 'down' ? 'mousePressed' : 'mouseReleased',
            x: input.x * size.width, y: input.y * size.height, modifiers,
            button: input.button, buttons: input.buttons, clickCount: input.clicks,
        }];
        case 'wheel': return ['Input.dispatchMouseEvent', {
            type: 'mouseWheel', x: input.x * size.width, y: input.y * size.height, modifiers, deltaX: input.deltaX, deltaY: input.deltaY,
        }];
        case 'text': return ['Input.insertText', { text: input.text }];
        case 'key': {
            const { key, code, keyCode } = input;
            const params = { key, code, windowsVirtualKeyCode: keyCode, modifiers };
            if (input.event === 'up') return ['Input.dispatchKeyEvent', { ...params, type: 'keyUp' }];
            const shortcut = input.primary || input.control;
            const text = shortcut ? undefined : key === 'Enter' ? '\r' : [...key].length === 1 ? key : undefined;
            const command = input.primary ? editingCommand(key, input.shift === true) : undefined;
            return ['Input.dispatchKeyEvent', {
                ...params, type: text ? 'keyDown' : 'rawKeyDown', autoRepeat: input.repeat === true,
                ...(text ? { text } : {}), ...(command ? { commands: [command] } : {}),
            }];
        }
    }
}
