import { setTimeout as delay } from 'node:timers/promises';
import type { BrowserCommand, BrowserCommandResult } from '@plusplusoneplusplus/coc-shared/coc';
import type { BrowserControlPage, BrowserScrollDirection } from './browser-control-page';

/** The parts of a hosted view that running a page command needs. */
export interface BrowserCommandView {
    snapshot(): { title: string; url: string; loading: boolean };
    nav(action: 'back' | 'forward' | 'reload'): void | Promise<void>;
    waitForControlReady?(signal: AbortSignal): Promise<void>;
}

/** Evaluation errors meaning the document was replaced under a running snapshot. */
const DOCUMENT_GONE = /cannot find context with specified id|execution context was destroyed|stale browser frame context/i;
const SETTLE_SNAPSHOT_ATTEMPTS = 3;

/**
 * Runs one command against a tab. Actions end with a snapshot of the settled page. The host
 * handles tab-level commands first (`tabs`, `open`, `select`, `paste_html`, `request_human`);
 * they only settle here.
 */
export async function runBrowserPageCommand(page: BrowserControlPage, view: BrowserCommandView, tab: string, command: BrowserCommand, signal: AbortSignal): Promise<BrowserCommandResult> {
    switch (command.action) {
        case 'frames': return { tab, ...page.frameMetadata(command.offset) };
        case 'snapshot': {
            const snapshot = await page.snapshot({ ref: command.ref, all: command.all });
            const interactive = command.ref || command.all ? await page.snapshot() : snapshot;
            return {
                tab, title: snapshot.title, url: snapshot.url,
                elements: snapshot.elements, interactiveElements: interactive.elements,
                ...page.frameMetadata(0, undefined, command.ref),
            };
        }
        case 'read': return { tab, ...await page.readPage(command.ref, command.offset ?? 0, command.frame), ...page.frameMetadata(0, command.frame, command.ref) };
        case 'eval': return { tab, ...await page.evaluateForTool(command.js!, command.frame), ...page.frameMetadata(0, command.frame) };
        case 'screenshot': {
            const image = await page.screenshot(command.ref, command.format);
            const { title, url } = view.snapshot();
            return { tab, title, url, image, ...page.frameMetadata(0, undefined, command.ref) };
        }
        case 'click': await page.click(command.ref!); break;
        case 'type': await page.type(command.ref!, command.text!, command.submit); break;
        case 'select_option': await page.selectOption(command.ref!, command.value!); break;
        case 'press': await page.press(command.key!, command.frame); break;
        case 'scroll': await page.scroll((command.direction ?? 'down') as BrowserScrollDirection, command.ref, command.frame); break;
        case 'navigate': await view.nav(command.direction as 'back' | 'forward' | 'reload'); break;
        case 'wait': await page.wait(command.text ?? command.ms!, signal, command.frame); break;
    }
    // A navigation can still start after readiness (WebKit runs a form.submit() scheduled during load
    // late); when it takes the document mid-snapshot, the page is settling, so wait and read again.
    for (let attempt = 1; ; attempt++) {
        signal.throwIfAborted();
        await view.waitForControlReady?.(signal);
        while (view.snapshot().loading) {
            await delay(25, undefined, { signal });
            signal.throwIfAborted();
        }
        try {
            const snapshot = await page.snapshot();
            return { tab, title: snapshot.title, url: snapshot.url, elements: snapshot.elements, ...page.frameMetadata() };
        } catch (error) {
            if (attempt >= SETTLE_SNAPSHOT_ATTEMPTS || !(error instanceof Error) || !DOCUMENT_GONE.test(error.message)) throw error;
        }
    }
}
