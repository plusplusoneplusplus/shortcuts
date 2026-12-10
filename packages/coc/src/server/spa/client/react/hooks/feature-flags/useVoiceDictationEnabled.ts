import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isVoiceDictationEnabled } from '../../utils/config';

/**
 * Live `voice.enabled` flag; tracks runtime config updates.
 * Global admin setting; disabled by default.
 */
export function useVoiceDictationEnabled(): boolean {
    const [enabled, setEnabled] = useState(isVoiceDictationEnabled());
    useEffect(() => {
        const onConfigUpdated = () => setEnabled(isVoiceDictationEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
    }, []);
    return enabled;
}
