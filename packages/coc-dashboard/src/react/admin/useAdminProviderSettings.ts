/**
 * useAdminProviderSettings — controller for the AI Providers page.
 *
 * Owns the default provider, per-provider switches, Auto routing profile and Claude proxy address (each saved as soon as
 * it changes), plus provider availability, optional-SDK installs and the quota snapshot.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AdminAutoProviderRoutingConfig, AdminConcreteAgentProvider, AdminConfigUpdate, ProviderInstallStatus } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClientErrorMessage } from '../api/cocClient';
import { agentProvidersApi } from '../api/agentProviders';
import { fetchProviderQuota } from '../shared/useAgentProvidersQuota';
import type { ProviderQuotaList } from '../shared/quotaUtils';
import { applyRuntimeConfigPatch } from '../utils/config';
import { normalizeAutoProviderRoutingConfig, PROVIDER_IDS, type NormalizedAutoProviderRoutingConfig } from './autoRoutingConfig';
import { useAdminServer } from './adminTarget';
import { checkClaudeProxy, updateServerConfig } from '../api/settings';
import { tr } from '../../i18n';

/** Providers that can be turned off. Copilot is always on. */
export type OptionalProvider = Exclude<AdminConcreteAgentProvider, 'copilot'>;

export interface ProviderSettings {
    defaultProvider: AdminConcreteAgentProvider;
    enabled: Record<OptionalProvider, boolean>;
    autoRouting: boolean;
    autoConfig: NormalizedAutoProviderRoutingConfig;
    /** Claude's proxy address, '' for Anthropic directly; undefined when the server has no such setting. */
    claudeBaseUrl: string | undefined;
    /** Codex's, '' for OpenAI directly. */
    codexBaseUrl: string | undefined;
}

const INITIAL: ProviderSettings = {
    defaultProvider: 'copilot',
    enabled: { codex: false, claude: false, freehand: false },
    autoRouting: false,
    autoConfig: normalizeAutoProviderRoutingConfig(undefined),
    claudeBaseUrl: undefined,
    codexBaseUrl: undefined,
};

function readSettings(resolved: any): ProviderSettings {
    return {
        defaultProvider: PROVIDER_IDS.includes(resolved.defaultProvider) ? resolved.defaultProvider : 'copilot',
        enabled: {
            codex: resolved.codex?.enabled ?? false,
            claude: resolved.claude?.enabled ?? false,
            freehand: resolved.freehand?.enabled ?? false,
        },
        autoRouting: resolved.features?.autoAgentProviderRouting ?? false,
        autoConfig: normalizeAutoProviderRoutingConfig(resolved.agentProviderRouting?.auto as AdminAutoProviderRoutingConfig | undefined),
        claudeBaseUrl: resolved.claude?.baseUrl,
        codexBaseUrl: resolved.codex?.baseUrl,
    };
}

/** The config keys that differ between two settings. */
function configChanges(from: ProviderSettings, to: ProviderSettings): Record<string, unknown> {
    const changes: Record<string, unknown> = {};
    if (to.defaultProvider !== from.defaultProvider) changes.defaultProvider = to.defaultProvider;
    for (const id of ['codex', 'claude', 'freehand'] as const) {
        if (to.enabled[id] !== from.enabled[id]) changes[`${id}.enabled`] = to.enabled[id];
    }
    if (to.autoRouting !== from.autoRouting) changes['features.autoAgentProviderRouting'] = to.autoRouting;
    if (to.autoConfig !== from.autoConfig) changes['agentProviderRouting.auto'] = to.autoConfig;
    if (to.claudeBaseUrl !== from.claudeBaseUrl) changes['claude.baseUrl'] = to.claudeBaseUrl;
    if (to.codexBaseUrl !== from.codexBaseUrl) changes['codex.baseUrl'] = to.codexBaseUrl;
    return changes;
}

export interface UseAdminProviderSettingsOptions {
    addToast: (message: string, type: 'success' | 'error') => void;
    /** True while the AI Providers page is open and the quota should load. */
    quotaActive: boolean;
}

export function useAdminProviderSettings({ addToast, quotaActive }: UseAdminProviderSettingsOptions) {
    const adminServer = useAdminServer();
    const [settings, setSettings] = useState<ProviderSettings>(INITIAL);
    const settingsRef = useRef(settings);
    /** What the server last accepted; a failed save goes back to this. */
    const savedRef = useRef(settings);
    const saveQueue = useRef<Promise<unknown>>(Promise.resolve());
    const pendingSaves = useRef(0);
    const [saving, setSaving] = useState(false);
    const [restartPending, setRestartPending] = useState(false);
    const [availability, setAvailability] = useState<Record<string, { available: boolean; error?: string }>>({});
    const [installStatuses, setInstallStatuses] = useState<Record<string, ProviderInstallStatus>>({});
    const [installErrors, setInstallErrors] = useState<Record<string, string | undefined>>({});
    const [toolVersions, setToolVersions] = useState<Record<string, string>>({});
    const installPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

    const [quotaData, setQuotaData] = useState<ProviderQuotaList | null>(null);
    const [quotaLoading, setQuotaLoading] = useState(false);
    const [quotaError, setQuotaError] = useState<string | null>(null);

    const show = useCallback((next: ProviderSettings) => {
        settingsRef.current = next;
        setSettings(next);
    }, []);

    /** Loads the values from a freshly-fetched resolved config. */
    const hydrate = useCallback((resolved: any) => {
        const loaded = readSettings(resolved);
        savedRef.current = loaded;
        show(loaded);
    }, [show]);

    /** Shows `patch` at once and saves it. Saves run one at a time; one failure drops every change not yet saved. */
    const update = useCallback((patch: Partial<ProviderSettings>): Promise<boolean> => {
        show({ ...settingsRef.current, ...patch });
        pendingSaves.current++;
        setSaving(true);
        const run = saveQueue.current.then(async () => {
            const target = settingsRef.current;
            const changes = configChanges(savedRef.current, target);
            try {
                // An earlier save in the queue already carried this change.
                if (Object.keys(changes).length === 0) return true;
                const result = await updateServerConfig(changes as AdminConfigUpdate, adminServer.client);
                savedRef.current = target;
                if (result?.restartRequired) setRestartPending(true);
                if (!adminServer.isRemote) {
                    applyRuntimeConfigPatch({
                        defaultProvider: target.defaultProvider,
                        codexEnabled: target.enabled.codex,
                        claudeEnabled: target.enabled.claude,
                        freehandEnabled: target.enabled.freehand,
                        autoAgentProviderRoutingEnabled: target.autoRouting,
                    });
                }
                return true;
            } catch (err: unknown) {
                addToast(getSpaCocClientErrorMessage(err, tr('common.saveFailed')), 'error');
                show(savedRef.current);
                return false;
            } finally {
                pendingSaves.current--;
                if (pendingSaves.current === 0) setSaving(false);
            }
        });
        saveQueue.current = run;
        return run;
    }, [adminServer, addToast, show]);

    const setProviderEnabled = useCallback((provider: OptionalProvider, on: boolean) => {
        const { enabled, defaultProvider, autoConfig } = settingsRef.current;
        // Copilot can't be turned off, so it takes over wherever this provider was the choice.
        return update({
            enabled: { ...enabled, [provider]: on },
            ...(!on && defaultProvider === provider ? { defaultProvider: 'copilot' as const } : {}),
            ...(!on && autoConfig.fallbackProvider === provider ? { autoConfig: { ...autoConfig, fallbackProvider: 'copilot' as const } } : {}),
        });
    }, [update]);

    const loadStatuses = useCallback(() => {
        const api = agentProvidersApi(adminServer.client);
        api.sdkAvailability().then(setAvailability).catch(() => { /* rows keep saying "Checking" */ });
        api.list()
            .then(data => {
                const providers = data?.providers ?? [];
                setInstallStatuses(Object.fromEntries(providers.flatMap(p => p.installStatus ? [[p.id, p.installStatus]] : [])));
                setToolVersions(Object.fromEntries(providers.flatMap(p => p.toolVersion ? [[p.id, p.toolVersion]] : [])));
            })
            .catch(() => { /* non-fatal */ });
    }, [adminServer]);

    useEffect(() => { loadStatuses(); }, [loadStatuses]);

    /** Installs an optional provider and turns it on once it's there. */
    const install = useCallback(async (provider: 'codex' | 'claude') => {
        const settle = (status: ProviderInstallStatus, error?: string) => {
            setInstallStatuses(prev => ({ ...prev, [provider]: status }));
            setInstallErrors(prev => ({ ...prev, [provider]: error }));
        };
        settle('installing');
        const api = agentProvidersApi(adminServer.client);
        try {
            await api.installProvider(provider);
        } catch (err: unknown) {
            settle('install-failed', getSpaCocClientErrorMessage(err, tr('admin.installRequestFailed')));
            return;
        }
        if (installPollRef.current) clearInterval(installPollRef.current);
        installPollRef.current = setInterval(async () => {
            try {
                const res = await api.getProviderInstallStatus(provider);
                if (res.status !== 'installed' && res.status !== 'install-failed') return;
                if (!installPollRef.current) return;
                clearInterval(installPollRef.current);
                installPollRef.current = null;
                settle(res.status, res.error);
                if (res.status === 'installed') {
                    void setProviderEnabled(provider, true);
                    loadStatuses();
                }
            } catch { /* ignore transient poll errors */ }
        }, 2000);
    }, [adminServer, loadStatuses, setProviderEnabled]);

    useEffect(() => () => {
        if (installPollRef.current) clearInterval(installPollRef.current);
        installPollRef.current = null;
    }, []);

    const loadQuota = useCallback(async (force: boolean) => {
        setQuotaLoading(true);
        setQuotaError(null);
        try {
            setQuotaData(await fetchProviderQuota(adminServer.client, force));
        } catch (err: unknown) {
            setQuotaError(getSpaCocClientErrorMessage(err, tr('admin.failedToFetchQuota')));
        } finally {
            setQuotaLoading(false);
        }
    }, [adminServer]);

    useEffect(() => {
        if (quotaActive) void loadQuota(false);
    }, [quotaActive, loadQuota]);

    /** Whether the server can reach a proxy at `url`: null when it can, else why not. */
    const testProxy = useCallback((url: string): Promise<string | null> =>
        checkClaudeProxy(url, adminServer.client).then(() => null, err => getSpaCocClientErrorMessage(err, tr('admin.noAnswerFromTheProxy'))),
    [adminServer]);

    /** Checks every provider and its usage again. */
    const refresh = useCallback(() => {
        loadStatuses();
        void loadQuota(true);
    }, [loadStatuses, loadQuota]);

    return {
        settings, update, setProviderEnabled, saving, restartPending,
        availability, installStatuses, installErrors, toolVersions, install,
        quotaData, quotaLoading, quotaError, refresh, testProxy,
        hydrate,
    };
}

export type AdminProviderSettings = ReturnType<typeof useAdminProviderSettings>;
