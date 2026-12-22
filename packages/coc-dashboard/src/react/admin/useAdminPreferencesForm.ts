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
import { invalidateHtmlEmbedPreference } from '../hooks/preferences/useHtmlEmbedPreference';
import { useAdminServer } from './adminTarget';
import { patchUserPreferences, updateServerConfig } from '../api/settings';
import { tr } from '../../i18n';

export type Theme = 'light' | 'dark' | 'auto';
export type TaskCardDensity = 'compact' | 'dense';
export type ToolCompactness = 0 | 1 | 2 | 3;

interface AppearanceSnapshot {
    theme: string;
    languageSetting: LanguageSetting;
    reposSidebarCollapsed: boolean;
    htmlEmbedEnabled: boolean;
    promptAutocompleteEnabled: boolean;
    promptAutocompleteAiEnabled: boolean;
    taskCardDensity: TaskCardDensity;
    showReportIntent: boolean;
    toolCompactness: ToolCompactness;
}

export interface UseAdminPreferencesFormOptions {
    addToast: (message: string, type: 'success' | 'error') => void;
}

export function useAdminPreferencesForm({ addToast }: UseAdminPreferencesFormOptions) {
    const adminServer = useAdminServer();
    const [theme, setTheme] = useState<Theme>('auto');
    const [languageSetting, setLanguageSetting] = useState<LanguageSetting>('auto');
    const [reposSidebarCollapsed, setReposSidebarCollapsed] = useState(false);
    const [htmlEmbedEnabled, setHtmlEmbedEnabled] = useState(true);
    const [promptAutocompleteEnabled, setPromptAutocompleteEnabled] = useState(false);
    const [promptAutocompleteAiEnabled, setPromptAutocompleteAiEnabled] = useState(false);
    const [taskCardDensity, setTaskCardDensity] = useState<TaskCardDensity>('dense');
    const [showReportIntent, setShowReportIntent] = useState(false);
    const [toolCompactness, setToolCompactness] = useState<ToolCompactness>(3);
    const [appearanceSaving, setAppearanceSaving] = useState(false);
    const [appearanceSnapshot, setAppearanceSnapshot] = useState<AppearanceSnapshot>({
        theme: 'auto',
        languageSetting: 'auto',
        reposSidebarCollapsed: false,
        htmlEmbedEnabled: true,
        promptAutocompleteEnabled: false,
        promptAutocompleteAiEnabled: false,
        taskCardDensity: 'compact',
        showReportIntent: false,
        toolCompactness: 3,
    });

    /** Loads the config-backed display values. */
    const hydrateFromConfig = useCallback((resolved: any) => {
        const tcd = (resolved.taskCardDensity === 'dense' ? 'dense' : 'compact') as TaskCardDensity;
        const sri = resolved.showReportIntent ?? false;
        const tc = (resolved.toolCompactness ?? 1) as ToolCompactness;
        setTaskCardDensity(tcd);
        setShowReportIntent(sri);
        setToolCompactness(tc);
        setAppearanceSnapshot(prev => ({ ...prev, taskCardDensity: tcd, showReportIntent: sri, toolCompactness: tc }));
    }, []);

    /** Loads the global-preference values (theme, embeds, autocomplete). */
    const hydrateFromPreferences = useCallback((data: any) => {
        const t = (data.theme ?? 'auto') as Theme;
        const l = isLanguageSetting(data.language) ? data.language : 'auto';
        const r = data.reposSidebarCollapsed ?? false;
        const h = data.htmlEmbed?.enabled !== false;
        const pae = data.promptAutocomplete?.enabled === true;
        const paai = data.promptAutocomplete?.ai?.enabled === true;
        setTheme(t);
        setLanguageSetting(l);
        setReposSidebarCollapsed(r);
        setHtmlEmbedEnabled(h);
        setPromptAutocompleteEnabled(pae);
        setPromptAutocompleteAiEnabled(paai);
        setAppearanceSnapshot(prev => ({
            ...prev,
            theme: t,
            languageSetting: l,
            reposSidebarCollapsed: r,
            htmlEmbedEnabled: h,
            promptAutocompleteEnabled: pae,
            promptAutocompleteAiEnabled: paai,
        }));
    }, []);

    const appearanceDirty = theme !== appearanceSnapshot.theme ||
        languageSetting !== appearanceSnapshot.languageSetting ||
        reposSidebarCollapsed !== appearanceSnapshot.reposSidebarCollapsed ||
        htmlEmbedEnabled !== appearanceSnapshot.htmlEmbedEnabled ||
        promptAutocompleteEnabled !== appearanceSnapshot.promptAutocompleteEnabled ||
        promptAutocompleteAiEnabled !== appearanceSnapshot.promptAutocompleteAiEnabled ||
        taskCardDensity !== appearanceSnapshot.taskCardDensity ||
        showReportIntent !== appearanceSnapshot.showReportIntent ||
        toolCompactness !== appearanceSnapshot.toolCompactness;

    const handleSaveAppearance = useCallback(async () => {
        setAppearanceSaving(true);
        try {
            // Save preferences (theme, reposSidebarCollapsed, htmlEmbed)
            const languageChanged = languageSetting !== appearanceSnapshot.languageSetting;
            const prefsChanged = theme !== appearanceSnapshot.theme || languageChanged ||
                reposSidebarCollapsed !== appearanceSnapshot.reposSidebarCollapsed ||
                htmlEmbedEnabled !== appearanceSnapshot.htmlEmbedEnabled ||
                promptAutocompleteEnabled !== appearanceSnapshot.promptAutocompleteEnabled ||
                promptAutocompleteAiEnabled !== appearanceSnapshot.promptAutocompleteAiEnabled;
            if (prefsChanged) {
                await patchUserPreferences({
                    theme,
                    language: languageSetting,
                    reposSidebarCollapsed,
                    htmlEmbed: { enabled: htmlEmbedEnabled },
                    promptAutocomplete: {
                        enabled: promptAutocompleteEnabled,
                        ai: { enabled: promptAutocompleteAiEnabled },
                    },
                }, adminServer.client);
            }
            // Save config-backed display values
            const configChanged = taskCardDensity !== appearanceSnapshot.taskCardDensity ||
                showReportIntent !== appearanceSnapshot.showReportIntent ||
                toolCompactness !== appearanceSnapshot.toolCompactness;
            if (configChanged) {
                await updateServerConfig({ taskCardDensity, showReportIntent, toolCompactness }, adminServer.client);
            }
            addToast(tr('admin.settingsSaved'), 'success');
            if (!adminServer.isRemote) invalidateDisplaySettings();
            if (!adminServer.isRemote) invalidateHtmlEmbedPreference();
            setAppearanceSnapshot({
                theme,
                languageSetting,
                reposSidebarCollapsed,
                htmlEmbedEnabled,
                promptAutocompleteEnabled,
                promptAutocompleteAiEnabled,
                taskCardDensity,
                showReportIntent,
                toolCompactness,
            });
            // Text is fixed when the page loads, so a new language needs a new page.
            if (languageChanged && !adminServer.isRemote) window.location.reload();
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, tr('common.saveFailed')), 'error');
        } finally {
            setAppearanceSaving(false);
        }
    }, [adminServer, theme, languageSetting, reposSidebarCollapsed, htmlEmbedEnabled, promptAutocompleteEnabled, promptAutocompleteAiEnabled, taskCardDensity, showReportIntent, toolCompactness, appearanceSnapshot, addToast]);
    const handleCancelAppearance = useCallback(() => {
        setTheme(appearanceSnapshot.theme as Theme);
        setLanguageSetting(appearanceSnapshot.languageSetting);
        setReposSidebarCollapsed(appearanceSnapshot.reposSidebarCollapsed);
        setHtmlEmbedEnabled(appearanceSnapshot.htmlEmbedEnabled);
        setPromptAutocompleteEnabled(appearanceSnapshot.promptAutocompleteEnabled);
        setPromptAutocompleteAiEnabled(appearanceSnapshot.promptAutocompleteAiEnabled);
        setTaskCardDensity(appearanceSnapshot.taskCardDensity);
        setShowReportIntent(appearanceSnapshot.showReportIntent);
        setToolCompactness(appearanceSnapshot.toolCompactness);
    }, [appearanceSnapshot]);

    return {
        theme, setTheme,
        languageSetting, setLanguageSetting,
        reposSidebarCollapsed, setReposSidebarCollapsed,
        htmlEmbedEnabled, setHtmlEmbedEnabled,
        promptAutocompleteEnabled, setPromptAutocompleteEnabled,
        promptAutocompleteAiEnabled, setPromptAutocompleteAiEnabled,
        taskCardDensity, setTaskCardDensity,
        showReportIntent, setShowReportIntent,
        toolCompactness, setToolCompactness,
        appearanceDirty, appearanceSaving,
        handleSaveAppearance, handleCancelAppearance,
        hydrateFromConfig, hydrateFromPreferences,
    };
}

export type AdminPreferencesForm = ReturnType<typeof useAdminPreferencesForm>;
