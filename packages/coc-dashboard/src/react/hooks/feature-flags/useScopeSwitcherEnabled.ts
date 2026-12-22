import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isScopeSwitcherEnabled } from '../../utils/config';

/**
 * Live `features.scopeSwitcher` flag; tracks runtime config updates.
 *
 * Disabled by default.
 */
export function useScopeSwitcherEnabled(): boolean {
    const [enabled, setEnabled] = useState(isScopeSwitcherEnabled());
    useEffect(() => {
        const onConfigUpdated = () => setEnabled(isScopeSwitcherEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
    }, []);
    return enabled;
}
