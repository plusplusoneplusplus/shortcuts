import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isSchedulesInScheduledSlideEnabled } from '../../utils/config';

/**
 * Live `features.schedulesInScheduledSlide` flag; tracks runtime config updates.
 *
 * Enabled by default.
 */
export function useSchedulesInScheduledSlideEnabled(): boolean {
    const [enabled, setEnabled] = useState(isSchedulesInScheduledSlideEnabled());
    useEffect(() => {
        const onConfigUpdated = () => setEnabled(isSchedulesInScheduledSlideEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
    }, []);
    return enabled;
}
