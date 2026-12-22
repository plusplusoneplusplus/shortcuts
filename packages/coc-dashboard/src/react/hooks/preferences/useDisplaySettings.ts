/**
 * useDisplaySettings — fetches display-related settings from the admin config API.
 * Caches the result in a module-level variable so all components share one fetch.
 */

import { useState, useEffect } from 'react';
import {
    isDreamsEnabled,
    isMyWorkEnabled,
    isTerminalEnabled,
    isVimNavigationEnabled,
} from '../../utils/config';
import { getServerConfig } from '../../api/settings';

interface DisplaySettings {
    showReportIntent: boolean;
    toolCompactness: 0 | 1 | 2 | 3;
    taskCardDensity: 'compact' | 'dense';
    groupSingleLineMessages: boolean;
    terminalEnabled: boolean;
    myWorkEnabled: boolean;
    dreamsEnabled: boolean;
    vimNavigationEnabled: boolean;
}

const DEFAULT_SETTINGS: DisplaySettings = {
    showReportIntent: false,
    toolCompactness: 3,
    taskCardDensity: 'dense',
    groupSingleLineMessages: true,
    terminalEnabled: true,
    myWorkEnabled: false,
    dreamsEnabled: false,
    vimNavigationEnabled: false,
};

/** Build initial settings seeded from window.__DASHBOARD_CONFIG__ when available. */
function getInitialSettings(): DisplaySettings {
    return {
        ...DEFAULT_SETTINGS,
        terminalEnabled: isTerminalEnabled(),
        myWorkEnabled: isMyWorkEnabled(),
        dreamsEnabled: isDreamsEnabled(),
        vimNavigationEnabled: isVimNavigationEnabled(),
    };
}

let cachedSettings: DisplaySettings | null = null;
let fetchPromise: Promise<DisplaySettings> | null = null;

async function fetchDisplaySettings(): Promise<DisplaySettings> {
    try {
        const data = await getServerConfig();
        const resolved = (data as any)?.resolved;
        return {
            showReportIntent: resolved?.showReportIntent ?? false,
            toolCompactness: (resolved?.toolCompactness ?? 3) as 0 | 1 | 2 | 3,
            taskCardDensity: (resolved?.taskCardDensity === 'compact' ? 'compact' : 'dense') as 'compact' | 'dense',
            groupSingleLineMessages: resolved?.groupSingleLineMessages ?? true,
            terminalEnabled: resolved?.terminal?.enabled ?? true,
            myWorkEnabled: resolved?.myWork?.enabled ?? false,
            dreamsEnabled: resolved?.dreams?.enabled ?? false,
            vimNavigationEnabled: resolved?.vimNavigation?.enabled ?? false,
        };
    } catch {
        return DEFAULT_SETTINGS;
    }
}

function getOrFetch(): Promise<DisplaySettings> {
    if (cachedSettings) return Promise.resolve(cachedSettings);
    if (!fetchPromise) {
        fetchPromise = fetchDisplaySettings().then(settings => {
            cachedSettings = settings;
            fetchPromise = null;
            return settings;
        });
    }
    return fetchPromise;
}

/** Invalidate cache so the next hook mount re-fetches. */
export function invalidateDisplaySettings(): void {
    cachedSettings = null;
    fetchPromise = null;
}

export function useDisplaySettings(): DisplaySettings {
    const [settings, setSettings] = useState<DisplaySettings>(cachedSettings ?? getInitialSettings());

    useEffect(() => {
        let cancelled = false;
        getOrFetch().then(s => { if (!cancelled) setSettings(s); });
        return () => { cancelled = true; };
    }, []);

    return settings;
}
