import { useEffect, useState } from 'react';

/** How long a connected server must stay unreachable before the sidebar shows it as offline. */
export const OFFLINE_SETTLE_MS = 5_000;

/**
 * Follows `flag`, but a flag that turns on only shows after it has held for `ms`.
 * Turning off is immediate. A flag that is already on at mount shows at once.
 */
export function useDelayedFlag(flag: boolean, ms: number): boolean {
    const [shown, setShown] = useState(flag);
    useEffect(() => {
        if (!flag || ms <= 0) { setShown(flag); return undefined; }
        const timer = setTimeout(() => setShown(true), ms);
        return () => clearTimeout(timer);
    }, [flag, ms]);
    return ms <= 0 ? flag : flag && shown;
}
