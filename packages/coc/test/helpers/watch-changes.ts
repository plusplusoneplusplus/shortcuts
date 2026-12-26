/**
 * Waits on a real server's EventService.Watch `changes` stream (what replaced
 * the /ws broadcasts) for a Changed signal of `topic` that `match` accepts,
 * after `trigger` runs once the stream is open.
 */
import { createCocClient, createCocTransport, EventService, type Changed } from '@plusplusoneplusplus/coc-api';

export async function waitForChange(
    baseUrl: string,
    topic: string,
    trigger: () => Promise<unknown>,
    match: (changed: Changed) => boolean = () => true,
    timeoutMs = 10_000,
): Promise<Changed> {
    const client = createCocClient(EventService, createCocTransport({ baseUrl }));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let triggered: Promise<unknown> | undefined;
    let failure: unknown;
    try {
        const stream = client.watch(
            { subscriptions: [{ id: 'changes', target: { case: 'changes', value: { topics: [topic] } } }] },
            { signal: controller.signal },
        );
        // The server subscribes before its first answer; trigger once it has answered (or right away).
        const fire = () => {
            if (triggered) {return;}
            triggered = trigger().catch(error => { failure = error; controller.abort(); });
        };
        setTimeout(fire, 200);
        for await (const res of stream) {
            fire();
            if (res.event.case === 'changed' && res.event.value.topic === topic && match(res.event.value)) {
                // The signal can come before the call that caused it has answered.
                await triggered;
                return res.event.value;
            }
        }
        throw new Error(`Watch ended without a ${topic} change`);
    } catch (error) {
        if (failure) {throw failure;}
        if (controller.signal.aborted) {throw new Error(`Timed out waiting for a ${topic} change`);}
        throw error;
    } finally {
        clearTimeout(timer);
        controller.abort();
    }
}
