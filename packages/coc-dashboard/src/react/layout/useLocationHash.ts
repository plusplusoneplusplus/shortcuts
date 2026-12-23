import { useSyncExternalStore } from 'react';

function subscribe(onChange: () => void): () => void {
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
}

export function useLocationHash(): string {
    return useSyncExternalStore(subscribe, () => window.location.hash);
}
