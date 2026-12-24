import type { BrowserCommand, BrowserControlElement, BrowserControlFrame, BrowserControlTab, BrowserCommandResult, BrowserCommandRequest, BrowserNavigationPrompt, BrowserTakeoverState } from './generated-helper-types';
export type { BrowserCommand, BrowserControlElement, BrowserControlFrame, BrowserControlTab, BrowserCommandResult, BrowserCommandRequest, BrowserNavigationPrompt, BrowserTakeoverState } from './generated-helper-types';
import { BROWSER_ACTIONS, BROWSER_TOOL_DESCRIPTION, BROWSER_SCHEMA_CHAR_BUDGET } from './generated-helper-types';
export { BROWSER_ACTIONS, BROWSER_TOOL_DESCRIPTION, BROWSER_SCHEMA_CHAR_BUDGET } from './generated-helper-types';
export type BrowserCommandReply =
    | { id: string; ok: true; result: BrowserCommandResult }
    | { id: string; ok: false; error: string };

/** The user's answer to a navigation approval prompt. */
export type BrowserNavigationAnswer = 'once' | 'always' | 'deny';

export interface BrowserControlRuntime {
    getEnabled(): boolean;
    /** Names a browser other than the desktop's and its limits, completing "browse and interact with …". */
    getGuidance?(): string | undefined;
    getHumanTakeoverRevision?(workspaceId: string, processId: string): number | Promise<number>;
    execute(workspaceId: string, processId: string, command: BrowserCommand, selectedTab?: string, signal?: AbortSignal, turnId?: string, observedTakeoverRevision?: number, inputAllowed?: boolean): Promise<BrowserCommandResult>;
    /** Whether chats may run the app they change (`app_preview`). */
    getAppPreviewEnabled?(): boolean;
    runApp?(workspaceId: string, processId: string, args: AppPreviewArgs, signal?: AbortSignal): Promise<object>;
}

export interface AppPreviewArgs { action: 'start' | 'stop' | 'output'; command?: string }

export { BROWSER_TOOL_PARAMETERS } from './generated-helper-types';

const ACTION_PARAMS: Record<BrowserCommand['action'], { allowed: string[]; required: string[] }> = {
    request_human: { allowed: ['text'], required: ['text'] },
    tabs: { allowed: [], required: [] },
    open: { allowed: ['url', 'newTab'], required: ['url'] },
    select: { allowed: ['tab'], required: ['tab'] },
    snapshot: { allowed: ['ref', 'all'], required: [] },
    read: { allowed: ['ref', 'frame', 'offset'], required: [] },
    click: { allowed: ['ref'], required: ['ref'] },
    type: { allowed: ['ref', 'text', 'submit'], required: ['ref', 'text'] },
    select_option: { allowed: ['ref', 'value'], required: ['ref', 'value'] },
    press: { allowed: ['key', 'frame'], required: ['key'] },
    scroll: { allowed: ['ref', 'frame', 'direction'], required: [] },
    navigate: { allowed: ['direction'], required: ['direction'] },
    wait: { allowed: ['text', 'ms', 'frame'], required: [] },
    screenshot: { allowed: ['ref', 'format', 'view'], required: [] },
    eval: { allowed: ['js', 'frame'], required: ['js'] },
    frames: { allowed: ['offset'], required: [] },
    paste_html: { allowed: ['ref', 'html', 'text', 'replaceClipboard'], required: ['ref', 'html', 'text'] },
};

/** Shared action validation; model and desktop boundaries use the same contract. */
export function assertBrowserCommand(raw: unknown): asserts raw is BrowserCommand {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('browser requires an object');
    const args = raw as Record<string, unknown>;
    if (typeof args.action !== 'string' || !BROWSER_ACTIONS.some(action => action === args.action)) {
        throw new TypeError('Unknown browser action');
    }
    const action = args.action as BrowserCommand['action'];
    const { allowed, required } = ACTION_PARAMS[action];
    for (const [name, value] of Object.entries(args)) {
        if (name === 'action') continue;
        if (!allowed.includes(name)) throw new TypeError(`${action}: unexpected parameter ${name}`);
        if (name === 'all' || name === 'newTab' || name === 'submit' || name === 'view' || name === 'replaceClipboard') {
            if (typeof value !== 'boolean') throw new TypeError(`${name} must be boolean`);
        } else if (name === 'offset' || name === 'ms') {
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || (name === 'ms' && value > 60_000)) {
                throw new TypeError(`${name} must be a nonnegative integer${name === 'ms' ? ' up to 60000' : ''}`);
            }
        } else if (typeof value !== 'string') {
            throw new TypeError(`${name} must be string`);
        } else if (name !== 'text' && name !== 'value' && !value.trim()) {
            throw new TypeError(`${name} must not be empty`);
        } else if (name === 'frame' && value.length > 256) {
            throw new TypeError('frame handle is too long');
        } else if (name === 'frame' && /[\s|[\]]/.test(value)) {
            throw new TypeError('invalid frame handle');
        }
    }
    for (const name of required) if (!Object.prototype.hasOwnProperty.call(args, name)) throw new TypeError(`${action}: ${name} is required`);
    if (action === 'request_human' && (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000)) throw new TypeError('request_human requires a reason of 1 to 2000 characters');
    if (action === 'paste_html' && (String(args.html).length + String(args.text).length > 128000)) {
        throw new TypeError('Rich paste exceeds 128000 characters');
    }
    if ('frame' in args && 'ref' in args) throw new TypeError(`${action}: ref and frame cannot be combined`);
    if (action === 'wait' && 'frame' in args && 'ms' in args) throw new TypeError('frame is only valid for text wait');
    if (action === 'wait' && (('text' in args) === ('ms' in args))) throw new TypeError('wait requires exactly one of text or ms');
    if (action === 'wait' && typeof args.text === 'string' && !args.text.trim()) throw new TypeError('wait text must not be empty');
    if (action === 'scroll') {
        if (!('ref' in args) && !('direction' in args)) throw new TypeError('scroll requires ref or direction');
        if ('direction' in args && !['up', 'down', 'left', 'right'].includes(String(args.direction))) throw new TypeError('scroll direction must be up, down, left or right');
    }
    if (action === 'navigate' && !['back', 'forward', 'reload'].includes(String(args.direction))) throw new TypeError('navigate direction must be back, forward or reload');
    if ('format' in args && args.format !== 'jpeg' && args.format !== 'png') throw new TypeError('format must be jpeg or png');
}

export function parseBrowserCommand(raw: unknown): BrowserCommand {
    assertBrowserCommand(raw);
    return raw;
}
export type BrowserTakeoverAction = 'take' | 'return' | 'stop';
