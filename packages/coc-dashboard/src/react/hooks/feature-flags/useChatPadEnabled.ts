import { useEffect, useState } from 'react';
import { DASHBOARD_CONFIG_UPDATED_EVENT, isChatPadEnabled } from '../../utils/config';

/** Live, default-off `features.chatPad` setting. */
export function useChatPadEnabled(): boolean {
    const [enabled, setEnabled] = useState(isChatPadEnabled);
    useEffect(() => {
        const update = () => setEnabled(isChatPadEnabled());
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
        // Catch updates made after render but before the subscription was installed.
        update();
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
    }, []);
    return enabled;
}
