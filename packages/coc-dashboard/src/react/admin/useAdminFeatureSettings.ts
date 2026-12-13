/**
 * useAdminFeatureSettings — controller for the registry-driven "Workspace
 * Features" card.
 *
 * Owns the current + last-saved feature values (keyed by flat config key, e.g.
 * 'cron.enabled'), per-card saving/dirty state, the
 * runtime-config patch on save. Rows, dirty
 * state, and the save payload all derive from the admin setting registry —
 * adding a setting there with `ui` metadata surfaces it with no per-setting
 * code here.
 */
import { useCallback, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { invalidateDisplaySettings } from '../hooks/preferences/useDisplaySettings';
import { applyRuntimeConfigPatch } from '../utils/config';
import { useAdminServer } from './adminTarget';
import { loadEnabledAdminWorkspaceSkills } from './adminWorkspaceSkills';
import type { CocClient } from '@plusplusoneplusplus/coc-client';
import {
    ADMIN_SETTING_DEFINITIONS,
    getFeatureSettingTab,
    readAdminSettingValue,
    type FeatureSettingTab,
    type AdminSettingDefinition,
} from '@plusplusoneplusplus/coc-client';
import { updateServerConfig } from '../api/settings';

export type FeatureValues = Record<string, boolean | string | number>;

export const FEATURES_CARD_SETTINGS: readonly AdminSettingDefinition[] =
    ADMIN_SETTING_DEFINITIONS.filter(def => def.ui !== undefined);

export function readFeatureValues(resolved: unknown): FeatureValues {
    const values: FeatureValues = {};
    for (const def of FEATURES_CARD_SETTINGS) {
        values[def.key] = (readAdminSettingValue(def, resolved) ?? '') as boolean | string | number;
    }
    return values;
}

function configUpdate(values: FeatureValues): Record<string, boolean | string | number | null> {
    if (values['features.teamsOutboundCompliance'] === true
        && !String(values['teamsOutboundCompliance.prompt'] ?? '').trim()) {
        throw new Error('A nonblank decision prompt is required when outbound compliance check is enabled.');
    }
    const commandWorkspace = values['teamsRouting.workspaceId'];
    if (values['features.teamsIc3OwnCommands'] === true && !commandWorkspace) {
        throw new Error('Select a command workspace before enabling own commands.');
    }
    return Object.fromEntries(Object.entries(values).map(([key, value]) => {
        const spec = FEATURES_CARD_SETTINGS.find(def => def.key === key)?.value;
        return [key, value === '' && spec?.kind === 'enum' && spec.nullable ? null : value];
    }));
}

async function validateReactionDelegation(client: CocClient, values: FeatureValues): Promise<void> {
    if (values['features.teamsReactionDelegation'] !== true) return;
    const workspaceId = values['teamsRouting.workspaceId'];
    const dispatcherSkill = values['teamsReactionDelegation.dispatcherSkill'];
    if (typeof workspaceId !== 'string' || !workspaceId || typeof dispatcherSkill !== 'string' || !dispatcherSkill) {
        throw new Error('Select an execution workspace and dispatcher skill before enabling reaction delegation.');
    }
    const skills = await loadEnabledAdminWorkspaceSkills(client, workspaceId);
    if (!skills.some(skill => skill.name === dispatcherSkill)) {
        throw new Error('The dispatcher skill is missing or disabled in the execution workspace.');
    }
}

export function readRuntimeFeatureValues(values: FeatureValues): Record<string, unknown> {
    const runtimeValues: Record<string, unknown> = {};
    for (const def of FEATURES_CARD_SETTINGS) {
        if (def.runtimeFlag) runtimeValues[def.runtimeFlag] = values[def.key];
    }
    return runtimeValues;
}

/** Registry `ui` settings placed on the given settings tab. */
export function getTabFeatureSettings(tab: FeatureSettingTab): readonly AdminSettingDefinition[] {
    return FEATURES_CARD_SETTINGS.filter(def => getFeatureSettingTab(def) === tab);
}

export interface UseAdminFeatureSettingsOptions {
    addToast: (message: string, type: 'success' | 'error') => void;
}

export interface AdminFeatureSettings {
    featureValues: FeatureValues;
    setFeatureValues: React.Dispatch<React.SetStateAction<FeatureValues>>;
    featuresSaving: boolean;
    featuresDirty: boolean;
    handleSaveFeatures: () => Promise<void>;
    handleCancelFeatures: () => void;
    /** True when any toggle placed on `tab` differs from its last-saved value. */
    isTabDirty: (tab: FeatureSettingTab) => boolean;
    /** The tab whose feature section is currently saving, or null. */
    savingTab: FeatureSettingTab | null;
    /** Saves only the keys placed on `tab`; edits on other tabs stay pending. */
    handleSaveTab: (tab: FeatureSettingTab) => Promise<void>;
    /** Reverts only the keys placed on `tab`; edits on other tabs are kept. */
    handleCancelTab: (tab: FeatureSettingTab) => void;
    /** Loads current + snapshot values from a freshly-fetched resolved config. */
    hydrate: (resolved: unknown) => void;
}

export function useAdminFeatureSettings(options: UseAdminFeatureSettingsOptions): AdminFeatureSettings {
    const { addToast } = options;
    const adminServer = useAdminServer();
    const [featureValues, setFeatureValues] = useState<FeatureValues>(() => readFeatureValues(undefined));
    const [featuresSnapshot, setFeaturesSnapshot] = useState<FeatureValues>(() => readFeatureValues(undefined));
    const [featuresSaving, setFeaturesSaving] = useState(false);

    const hydrate = useCallback((resolved: unknown) => {
        const loaded = readFeatureValues(resolved);
        setFeatureValues(loaded);
        setFeaturesSnapshot(loaded);
    }, []);

    const featuresDirty = FEATURES_CARD_SETTINGS.some(def => featureValues[def.key] !== featuresSnapshot[def.key]);

    const handleSaveFeatures = useCallback(async () => {
        setFeaturesSaving(true);
        try {
            await validateReactionDelegation(adminServer.client, featureValues);
            await updateServerConfig(configUpdate(featureValues), adminServer.client);
            addToast('Settings saved', 'success');
            if (!adminServer.isRemote) invalidateDisplaySettings();
            if (!adminServer.isRemote) applyRuntimeConfigPatch(readRuntimeFeatureValues(featureValues));
            setFeaturesSnapshot({ ...featureValues });
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, 'Save failed'), 'error');
        } finally {
            setFeaturesSaving(false);
        }
    }, [adminServer, featureValues, addToast]);

    const handleCancelFeatures = useCallback(() => {
        setFeatureValues({ ...featuresSnapshot });
    }, [featuresSnapshot]);

    // Per-tab feature sections share this one value map, so each section only
    // saves/reverts its own keys and never touches pending edits on other tabs.
    const [savingTab, setSavingTab] = useState<FeatureSettingTab | null>(null);

    const isTabDirty = useCallback(
        (tab: FeatureSettingTab) => getTabFeatureSettings(tab).some(def => featureValues[def.key] !== featuresSnapshot[def.key]),
        [featureValues, featuresSnapshot],
    );

    const handleSaveTab = useCallback(async (tab: FeatureSettingTab) => {
        const defs = getTabFeatureSettings(tab);
        const saved: FeatureValues = {};
        for (const def of defs) saved[def.key] = featureValues[def.key];
        setSavingTab(tab);
        try {
            await validateReactionDelegation(adminServer.client, saved);
            await updateServerConfig(configUpdate(saved), adminServer.client);
            addToast('Settings saved', 'success');
            if (!adminServer.isRemote) invalidateDisplaySettings();
            const runtimeValues: Record<string, unknown> = {};
            for (const def of defs) {
                if (def.runtimeFlag) runtimeValues[def.runtimeFlag] = saved[def.key];
            }
            if (!adminServer.isRemote) applyRuntimeConfigPatch(runtimeValues);
            setFeaturesSnapshot(prev => ({ ...prev, ...saved }));
        } catch (err: unknown) {
            addToast(getSpaCocClientErrorMessage(err, 'Save failed'), 'error');
        } finally {
            setSavingTab(null);
        }
    }, [adminServer, featureValues, addToast]);

    const handleCancelTab = useCallback((tab: FeatureSettingTab) => {
        const reverted: FeatureValues = {};
        for (const def of getTabFeatureSettings(tab)) reverted[def.key] = featuresSnapshot[def.key];
        setFeatureValues(prev => ({ ...prev, ...reverted }));
    }, [featuresSnapshot]);

    return {
        featureValues,
        setFeatureValues,
        featuresSaving,
        featuresDirty,
        handleSaveFeatures,
        handleCancelFeatures,
        isTabDirty,
        savingTab,
        handleSaveTab,
        handleCancelTab,
        hydrate,
    };
}
