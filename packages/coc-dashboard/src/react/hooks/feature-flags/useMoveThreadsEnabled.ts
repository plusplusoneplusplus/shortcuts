import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isMoveThreadsEnabled } from '../../utils/config';

/** Live, default-off `features.moveThreads` setting. */
export function useMoveThreadsEnabled(): boolean {
    const [enabled, setEnabled] = useState(isMoveThreadsEnabled);
    useEffect(() => {
        const update = () => setEnabled(isMoveThreadsEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
        // Catch updates made after render but before the subscription was installed.
        update();
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
    }, []);
    return enabled;
}
