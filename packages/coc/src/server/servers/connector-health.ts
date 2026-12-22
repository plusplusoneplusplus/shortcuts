import { createConnectorHealthWait } from '@plusplusoneplusplus/coc-native';
import type { HealthChecker } from './remote-server-types';

export async function defaultHealthChecker(url: string, signal?: AbortSignal): Promise<boolean> {
    const res = await fetch(`${url}/api/health`, { signal });
    return res.ok;
}

/**
 * Poll `checker` until it answers true. Rust decides each request's budget,
 * whether to poll again and the timeout text; this runs the requests and sleeps.
 */
export async function waitForHealth(
    url: string,
    checker: HealthChecker,
    timeoutMs: number,
    pollMs: number,
    label: string = 'Tunnel',
    requestTimeoutMs: number = 5_000,
    signal?: AbortSignal,
    timeoutMessage?: () => string | undefined,
): Promise<void> {
    const wait = createConnectorHealthWait(label, timeoutMs, requestTimeoutMs, Date.now());
    for (;;) {
        const budget = wait.nextAttempt(Date.now());
        if (budget === null || budget === undefined) {
            break;
        }
        if (signal?.aborted) {
            throw signal.reason instanceof Error ? signal.reason : new Error(wait.cancelledMessage());
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), budget);
        try {
            if (await checker(url, controller.signal)) {
                clearTimeout(timer);
                return;
            }
        } catch (err) {
            wait.recordError(err instanceof Error ? err.message : String(err));
        } finally {
            clearTimeout(timer);
        }
        if (!wait.shouldPollAgain(Date.now())) {
            break;
        }
        await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    throw new Error(timeoutMessage?.() ?? wait.timeoutMessage());
}
