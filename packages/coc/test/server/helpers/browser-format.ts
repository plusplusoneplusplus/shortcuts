/** How the `browser` tool words a page (native `browser.*` operations), called directly. */
import type { BrowserCommandResult, BrowserControlElement } from '@plusplusoneplusplus/coc-shared/coc';
import { callNativeToolSync } from '../../../src/server/llm-tools/native-tool';

export const BROWSER_SNAPSHOT_CAP = 6000;
export const BROWSER_READ_CAP = 8000;
export const BROWSER_EVAL_CAP = 4000;
export const BROWSER_DELTA_LINES = 40;

export const formatBrowserFrameSnapshot = (result: BrowserCommandResult, all = false): string =>
    callNativeToolSync('browser.snapshot', { result, all });

export const formatBrowserSnapshot = (elements: BrowserControlElement[], all = false): string =>
    formatBrowserFrameSnapshot({ elements }, all);

export const formatBrowserDelta = (previous: Map<string, string>, current: Map<string, string>): string =>
    callNativeToolSync('browser.delta', { previous: [...previous], current: [...current] });
