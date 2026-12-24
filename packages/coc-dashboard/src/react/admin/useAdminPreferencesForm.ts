/**
 * useAdminPreferencesForm — controller for the "Theme, language & chat display" card.
 *
 * The card hydrates from two sources — the resolved admin config and the global preferences endpoint — so it exposes
 * two hydrate helpers that each patch the shared dirty snapshot.
 */
import { useCallback, useState } from 'react';
import { isLanguageSetting, type LanguageSetting } from '@plusplusoneplusplus/coc-shared/i18n';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { invalidateDisplaySettings } from '../hooks/preferences/useDisplaySettings';
import { useAdminServer } from './adminTarget';
import { patchUserPreferences, updateServerConfig } from '../api/settings';
import { tr } from '../../i18n';

export type Theme = 'light' | 'dark' | 'auto';
export type ToolCompactness = 0 | 1 | 2 | 3;

interface AppearanceSnapshot {
    theme: string;
    languageSetting: LanguageSetting;
    promptAutocompleteEnabled: boolean;
    promptAutocompleteAiEnabled: boolean;
    toolCompactness: ToolCompactness;
}

export interface UseAdminPreferencesFormOptions {
    addToast: (message: string, type: 'success' | 'error') => void;
}

export function useAdminPreferencesForm({ addToast }: UseAdminPreferencesFormOptions) {
    const adminServer = useAdminServer();
    const [theme, setTheme] = useState<Theme>('auto');
    const [languageSetting, setLanguageSetting] = useState<LanguageSetting>('auto');
    const [promptAutocompleteEnabled, setPromptAutocompleteEnabled] = useState(false);
    const [promptAutocompleteAiEnabled, setPromptAutocompleteAiEnabled] = useState(false);
    const [toolCompactness, setToolCompactness] = useState<ToolCompactness>(3);
    const [appearanceSaving, setAppearanceSaving] = useState(false);
    const [appearanceSnapshot, setAppearanceSnapshot] = useState<AppearanceSnapshot>({
        theme: 'auto',
        languageSetting: 'auto',
        promptAutocompleteEnabled: false,
        promptAutocompleteAiEnabled: false,
        toolCompactness: 3,
    });

    /** Loads the config-backed display value. */
    const hydrateFromConfig = useCallback((resolved: any) => {
        const tc = (resolved.toolCompactness ?? 1) as ToolCompactness;
        setToolCompactness(tc);
        setAppearanceSnapshot(prev => ({ ...prev, toolCompactness: tc }));
    }, []);

    /** Loads the global-preference values (theme, language, autocomplete). */
    const hydrateFromPreferences = useCallback((data: any) => {
        const t = (data.theme ?? 'auto') as Theme;
        const l = isLanguageSetting(data.language) ? data.language : 'auto';
        const pae = data.promptAutocomplete?.enabled === true;
        const paai = data.promptAutocomplete?.ai?.enabled !== false;
        setTheme(t);
        setLanguageSetting(l);
        setPromptAutocompleteEnabled(pae);
        setPromptAutocompleteAiEnabled(paai);
        setAppearanceSnapshot(prev => ({
            ...prev,
            theme: t,
            languageSetting: l,
            promptAutocompleteEnabled: pae,
            promptAutocompleteAiEnabled: paai,
        }));
    }, []);

    const appearanceDirty = theme !== appearanceSnapshot.theme ||
        languageSetting !== appearanceSnapshot.languageSetting ||
        promptAutocompleteEnabled !== appearanceSnapshot.promptAutocompleteEnabled ||
        promptAutocompleteAiEnabled !== appearanceSnapshot.promptAutocompleteAiEnabled ||
        toolCompactness !== appearanceSnapshot.toolCompactness;

    const handleSaveAppearance = useCallback(async () => {
        setAppearanceSaving(true);
        try {
            // Save preferences (theme, language, autocomplete)
            const languageChanged = languageSetting !== appearanceSnapshot.languageSetting;
            const prefsChanged = theme !== appearanceSnapshot.theme || languageChanged ||
                promptAutocompleteEnabled !== appearanceSnapshot.promptAutocompleteEnabled ||
                promptAutocompleteAiEnabled !== appearanceSnapshot.promptAutocompleteAiEnabled;
            if (prefsChanged) {
                await patchUserPreferences({
                    theme,
                    language: languageSetting,
                    promptAutocomplete: {
                        enabled: promptAutocompleteEnabled,
                        ai: { enabled: promptAutocompleteAiEnabled },
                    },
                }, adminServer.client);
            }
            // Save config-backed display value
            const configChanged = toolCompactness !== appearanceSnapshot.toolCompactness;
            if (configChanged) {
                await updateServerConfig({ toolCompactness }, adminServer.client);
            }
            addToast(tr('admin.settingsSaved'), 'success');
            if (!adminServer.isRemote) invalidateDisplaySettings();
            setAppearanceSnapshot({
                theme,
                languageSetting,
                promptAutocompleteEnabled,
                promptAutocompleteAiEnabled,
                toolCompactness,
            });
            // Text is fixed when the page loads, so a new language needs a new page.
            if (languageChanged && !adminServer.isRemote) window.location.reload();
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, tr('common.saveFailed')), 'error');
        } finally {
            setAppearanceSaving(false);
        }
    }, [adminServer, theme, languageSetting, promptAutocompleteEnabled, promptAutocompleteAiEnabled, toolCompactness, appearanceSnapshot, addToast]);
    const handleCancelAppearance = useCallback(() => {
        setTheme(appearanceSnapshot.theme as Theme);
        setLanguageSetting(appearanceSnapshot.languageSetting);
        setPromptAutocompleteEnabled(appearanceSnapshot.promptAutocompleteEnabled);
        setPromptAutocompleteAiEnabled(appearanceSnapshot.promptAutocompleteAiEnabled);
        setToolCompactness(appearanceSnapshot.toolCompactness);
    }, [appearanceSnapshot]);

    return {
        theme, setTheme,
        languageSetting, setLanguageSetting,
        promptAutocompleteEnabled, setPromptAutocompleteEnabled,
        promptAutocompleteAiEnabled, setPromptAutocompleteAiEnabled,
        toolCompactness, setToolCompactness,
        appearanceDirty, appearanceSaving,
        handleSaveAppearance, handleCancelAppearance,
        hydrateFromConfig, hydrateFromPreferences,
    };
}

export type AdminPreferencesForm = ReturnType<typeof useAdminPreferencesForm>;
