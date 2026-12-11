import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isProjectsShellEnabled } from '../../utils/config';

/**
 * Live `features.projectsShell` flag (the "New look: Projects" toggle); tracks
 * runtime config updates so switching looks needs no reload. Off by default.
 */
export function useProjectsShellEnabled(): boolean {
    const [enabled, setEnabled] = useState(isProjectsShellEnabled());
    useEffect(() => {
        const onConfigUpdated = () => setEnabled(isProjectsShellEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, onConfigUpdated);
    }, []);
    return enabled;
}
