/**
 * usePanelFeatureFlags — the live admin flags the unified right panel reads,
 * refreshed whenever the dashboard runtime config changes.
 */

import { useEffect, useState } from 'react';
import {
    DASHBOARD_CONFIG_UPDATED_EVENT,
    isBrowserFavoritesEnabled,
    isBrowserTabShortcutsEnabled,
    isChatScopedBrowserTabsEnabled,
    isFileBlameEnabled,
    isFileHistoryEnabled,
    isPanelSourceSplitEnabled,
    isPanelTabGroupsEnabled,
    isPanelTabReorderingEnabled,
} from '../../../utils/config';

export interface PanelFeatureFlags {
    reorderEnabled: boolean;
    groupsEnabled: boolean;
    browserTabShortcutsEnabled: boolean;
    chatScopedBrowserTabs: boolean;
    browserFavoritesEnabled: boolean;
    splitEnabled: boolean;
    fileHistoryEnabled: boolean;
    fileBlameEnabled: boolean;
}

function readPanelFeatureFlags(): PanelFeatureFlags {
    return {
        reorderEnabled: isPanelTabReorderingEnabled(),
        groupsEnabled: isPanelTabGroupsEnabled(),
        browserTabShortcutsEnabled: isBrowserTabShortcutsEnabled(),
        chatScopedBrowserTabs: isChatScopedBrowserTabsEnabled(),
        browserFavoritesEnabled: isBrowserFavoritesEnabled(),
        splitEnabled: isPanelSourceSplitEnabled(),
        fileHistoryEnabled: isFileHistoryEnabled(),
        fileBlameEnabled: isFileBlameEnabled(),
    };
}

function sameFlags(a: PanelFeatureFlags, b: PanelFeatureFlags): boolean {
    return (Object.keys(a) as (keyof PanelFeatureFlags)[]).every(key => a[key] === b[key]);
}

export function usePanelFeatureFlags(): PanelFeatureFlags {
    const [flags, setFlags] = useState(readPanelFeatureFlags);
    useEffect(() => {
        const update = () => setFlags(prev => {
            const next = readPanelFeatureFlags();
            return sameFlags(prev, next) ? prev : next;
        });
        window.addEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
        return () => window.removeEventListener(DASHBOARD_CONFIG_UPDATED_EVENT, update);
    }, []);
    return flags;
}
