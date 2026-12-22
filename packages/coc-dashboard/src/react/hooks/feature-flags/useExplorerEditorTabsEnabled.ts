import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isExplorerEditorTabsEnabled } from '../../utils/config';

/**
 * Live `features.explorerEditorTabs` flag; tracks runtime config updates.
 *
 * Gates UI only — tab state lives in per-workspace local storage, so nothing server-side depends on the flag. Global
 * admin setting; disabled by default.
 */
export function useExplorerEditorTabsEnabled(): boolean {
    const [enabled, setEnabled] = useState(isExplorerEditorTabsEnabled());
    useEffect(() => {
        const onConfigUpdated = () => setEnabled(isExplorerEditorTabsEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
    }, []);
    return enabled;
}
