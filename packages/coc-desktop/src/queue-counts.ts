/**
 * Waiting and running task counts across every repo's queue, read with
 * ChatService.GetQueue (Connect JSON) from the server the desktop owns.
 * Throws `HTTP <status>` when the server answers with an error; resolves
 * `undefined` when the answer isn't a queue.
 */
export async function readQueueCounts(
    serverUrl: string,
    signal: AbortSignal,
    fetchFn: typeof fetch = globalThis.fetch,
): Promise<{ queued: number; running: number } | undefined> {
    const response = await fetchFn(new URL('/rpc/coc.v1.ChatService/GetQueue', serverUrl).href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statsOnly: true }),
        signal,
        redirect: 'error',
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
    }
    const body: unknown = await response.json();
    const stats = body && typeof body === 'object' && 'queue' in body && body.queue && typeof body.queue === 'object' && 'stats' in body.queue
        ? body.queue.stats : undefined;
    if (!stats || typeof stats !== 'object') return undefined;
    // Connect JSON leaves zero counts out. Pause markers are not counted as queued work.
    const count = (key: 'queued' | 'running') => {
        const value = (stats as Record<string, unknown>)[key];
        return typeof value === 'number' ? value : 0;
    };
    return { queued: count('queued'), running: count('running') };
}
