/**
 * Messages of `/ws/browser?workspaceId=…&processId=…`: the pages of one chat in the server's own
 * browser, one of them streamed as JPEG frames, plus the viewer's mouse and keyboard.
 *
 * A binary message is one frame: a byte holding the `seq` of the watch it answers, then the JPEG.
 */

import type { BrowserAnnotationDeliveryEvent, BrowserAnnotationEndReason, BrowserPinsCommand, BrowserPinsReport } from './browser-comments';

export interface BrowserStreamTab {
    /** The panel view the tab was opened for, or the browser's own id for a page the agent or a page opened. */
    id: string;
    title: string;
    url: string;
    loading: boolean;
    canGoBack: boolean;
    canGoForward: boolean;
    /** Sites whose sign-in the viewer shared with the page's private window; absent for the chat's own pages. */
    signedIn?: readonly string[];
}

/** One cookie of a shared sign-in. */
export interface BrowserStreamCookie {
    name: string;
    value: string;
    /** With a leading dot the cookie also goes to subdomains; without one only to this host. */
    domain: string;
    path: string;
    secure: boolean;
    httpOnly: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
    /** Unix seconds; absent for a session cookie. */
    expires?: number;
}

export interface BrowserStreamModifiers {
    alt?: boolean;
    shift?: boolean;
    /** Cmd on a Mac viewer and Ctrl elsewhere; the server presses its own platform's shortcut key. */
    primary?: boolean;
    /** The Ctrl key of a Mac viewer. */
    control?: boolean;
}

/** `x` and `y` are fractions of the page's width and height, so any drawn size works. */
export type BrowserStreamInput = BrowserStreamModifiers & (
    | { kind: 'mouse'; event: 'move' | 'down' | 'up'; x: number; y: number; button: 'none' | 'left' | 'middle' | 'right'; buttons: number; clicks: number }
    | { kind: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
    | { kind: 'key'; event: 'down' | 'up'; key: string; code: string; keyCode: number; repeat?: boolean }
    /** Pasted or composed text. */
    | { kind: 'text'; text: string }
);

/** The app a chat works on, which the server runs for its App tab. */
export interface BrowserStreamApp {
    status: 'starting' | 'running' | 'stopped' | 'failed';
    /** What starts it; before the first run, the command that last worked in the repository or none. */
    command: string;
    /** Its address while it runs. */
    url?: string;
    /** Why it failed. */
    error?: string;
}

/** The view, and so the tab id, that shows a chat's app. */
export type BrowserStreamAppView = `app:${string}`;

export type BrowserStreamClientMessage =
    /** Stream `tab`, once it is in the tab list, at this page size; null stops the stream. `scale` is the viewer's pixel ratio. */
    | { type: 'watch'; seq: number; tab: string | null; width?: number; height?: number; scale?: number }
    /** The last frame was drawn; the next one may be sent. */
    | { type: 'drawn' }
    /** Open `url` in a new page that answers to the panel view `tab`. */
    | { type: 'open'; tab: string; url: string }
    | { type: 'navigate'; tab: string; url: string }
    | { type: 'nav'; tab: string; action: 'back' | 'forward' | 'reload' }
    | { type: 'input'; tab: string; input: BrowserStreamInput }
    | { type: 'close'; tab: string }
    /**
     * Comment mode: the user picks an element or area and writes on the page itself. With `pick` the page only
     * reports the selection, and the viewer has its own editor. `requestId` names one entry into the mode.
     */
    | { type: 'annotate'; tab: string; requestId: string; action: 'start'; pick?: boolean }
    | { type: 'annotate'; tab: string; requestId: string; action: 'stop' }
    /** Take a comment that is saved now off the overlay. */
    | { type: 'annotate'; tab: string; requestId: string; action: 'remove'; id: string }
    /** Replace the saved comments' pins on the page; answered with `pins`. */
    | { type: 'pins'; tab: string; command: BrowserPinsCommand }
    /**
     * Open `url` signed in with these cookies, in a window of its own that only viewers holding `key` can
     * see. `tab` is where errors belong. Later shares with the same key add to that window.
     */
    | { type: 'share'; key: string; tab: string; url: string; cookies: BrowserStreamCookie[] }
    /** Show the window of an earlier `share` again after reconnecting. */
    | { type: 'resume'; key: string }
    /** Close the viewer's signed-in window and forget its cookies. */
    | { type: 'stopSharing' }
    /** Run the chat's app in its folder, or run it again; without a command, the last one. `tab` is where errors belong. */
    | { type: 'app'; action: 'start'; tab: string; command?: string }
    | { type: 'app'; action: 'stop' }
    /** The viewer shows the app: it gets the command to offer and the output, until `hide`. */
    | { type: 'app'; action: 'show'; tab: string }
    | { type: 'app'; action: 'hide' };

export type BrowserStreamServerMessage =
    /** `comments`: this server takes `annotate` and `pins`. `apps`: it takes `app`. */
    | { type: 'tabs'; tabs: BrowserStreamTab[]; comments?: boolean; apps?: boolean }
    | ({ type: 'app' } & BrowserStreamApp)
    /** The app's output: `more` follows on from the last message, anything else replaces it. */
    | { type: 'appOutput'; text: string; more: boolean }
    | { type: 'annotation'; tab: string; requestId: string; event:
        | { type: 'started'; active: boolean }
        | { type: 'events'; events: BrowserAnnotationDeliveryEvent[] }
        | { type: 'ended'; reason: BrowserAnnotationEndReason; error?: string } }
    /** No report: the pins could not be drawn. */
    | { type: 'pins'; tab: string; report?: BrowserPinsReport }
    | { type: 'error'; tab: string; message: string }
    /** The `share` sent for `tab` is open. */
    | { type: 'shared'; tab: string };

/** Close code of a server whose own browser is off; the viewer does not reconnect. */
export const BROWSER_STREAM_OFF = 4003;
