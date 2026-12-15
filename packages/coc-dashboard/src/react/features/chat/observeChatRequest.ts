/** Warn about a slow acknowledgement without cancelling or replaying a write. */
export async function observeChatRequest<T>(request: Promise<T>, onSlow: () => void, signal: AbortSignal): Promise<T> {
    const timer = setTimeout(() => { if (!signal.aborted) onSlow(); }, 5_000);
    const clear = () => clearTimeout(timer);
    signal.addEventListener('abort', clear, { once: true });
    if (signal.aborted) clear();
    try {
        return await request;
    } finally {
        clear();
        signal.removeEventListener('abort', clear);
    }
}
