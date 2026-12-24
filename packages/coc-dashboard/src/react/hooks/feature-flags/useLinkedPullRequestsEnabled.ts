import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isLinkedPullRequestsEnabled } from '../../utils/config';

/** Live, default-off `features.linkedPullRequests` setting. */
export function useLinkedPullRequestsEnabled(): boolean {
    const [enabled, setEnabled] = useState(isLinkedPullRequestsEnabled);
    useEffect(() => {
        const update = () => setEnabled(isLinkedPullRequestsEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
        // Catch updates made after render but before the subscription was installed.
        update();
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
    }, []);
    return enabled;
}
