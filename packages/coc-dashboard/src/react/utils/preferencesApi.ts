import type { OnboardingProgress } from '../contexts/AppContext';
import { patchUserPreferences } from '../api/settings';

export interface GlobalPreferencePatch {
    hasSeenWelcome?: boolean;
    onboardingProgress?: Partial<OnboardingProgress>;
    dismissedTips?: string[];
    activityFilters?: {
        workspace?: string;
        myWorkExcludedTypes?: string[];
    };
}

export function patchGlobalPreferences(patch: GlobalPreferencePatch): Promise<unknown> {
    return patchUserPreferences(patch);
}
