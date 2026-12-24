import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isReviewTestingEnabled } from '../../utils/config';

/** Live, default-off `features.reviewTesting` setting. */
export function useReviewTestingEnabled(): boolean {
    const [enabled, setEnabled] = useState(isReviewTestingEnabled);
    useEffect(() => {
        const update = () => setEnabled(isReviewTestingEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
        // Catch updates made after render but before the subscription was installed.
        update();
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
    }, []);
    return enabled;
}
