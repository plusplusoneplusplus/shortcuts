import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isQuickSwitcherEnabled } from '../../utils/config';

/**
 * Live `features.quickSwitcher` flag; tracks runtime config updates.
 * Experimental; off by default.
 */
export function useQuickSwitcherEnabled(): boolean {
    const [enabled, setEnabled] = useState(isQuickSwitcherEnabled());
    useEffect(() => {
        const onConfigUpdated = () => setEnabled(isQuickSwitcherEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
    }, []);
    return enabled;
}
