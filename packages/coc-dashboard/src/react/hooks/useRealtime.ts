import { useEffect, useRef } from 'react';
import { subscribeRealtime, type RealtimeFrames } from '../api/realtimeSocket';

/**
 * Listen on the shared live-update socket for `url` (see `realtimeSocket`).
 * `url: null` turns the listener off. `onMessage` receives every parsed server
 * message; the caller matches the events it needs.
 */
export function useRealtime(
    url: string | null,
    onMessage: (message: unknown) => void,
    frames?: RealtimeFrames,
): void {
    const onMessageRef = useRef(onMessage);
    onMessageRef.current = onMessage;
    const subscribe = frames?.subscribe;
    const unsubscribe = frames?.unsubscribe;
    useEffect(() => {
        if (url === null) return;
        return subscribeRealtime(url, {
            frames: subscribe ? { subscribe, unsubscribe } : undefined,
            onMessage: message => onMessageRef.current(message),
        });
    }, [url, subscribe, unsubscribe]);
}
