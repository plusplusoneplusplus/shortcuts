// Admin "Dreams" tab — the single home for Dreams configuration and activity.
//
// Lives in the dashboard's "Knowledge" nav group (alongside Memory and Skills) and is embedded inside the admin
// shell. This tab owns:
//   • the global `dreams.enabled` toggle,
//   • the running-interval (`dreams.idleCheckIntervalMs`, edited in minutes),
//   • default provider / model / timeout for idle-triggered Dream runs, and
//   • the "Dreams provider activity" queue + history.
//
// Config (form + dirty/save) and the provider-activity feed are owned by `AdminPanel` and passed in as props, so they
// load with the rest of the admin config and reuse the shared toast + runtime-flag plumbing.

import { SettingsCard } from '../../admin/SettingsCard';
import { AdminInputSuffix, AdminRow, AdminSeg, AdminToggle } from '../../admin/adminControls';
import type { AgentProviderWorkActivity } from '../../shared/providerActivity';
import { ProviderActivitySection } from './ProviderActivitySection';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

/** Editable global Dreams settings surfaced on the Dreams tab. */
export interface DreamsConfigForm {
    /** Global `dreams.enabled` flag — gates idle-time reflection everywhere. */
    enabled: boolean;
    /** Default provider for idle-triggered Dream runs; blank uses the global default provider. */
    provider: '' | 'copilot' | 'codex' | 'claude' | 'freehand';
    /** Optional default model for idle-triggered Dream runs. */
    model: string;
    /** Default Dream AI request timeout, edited in minutes and persisted as milliseconds. */
    timeoutMinutes: string;
    /** Automatic idle-check cadence, edited in minutes and persisted as milliseconds. */
    intervalMinutes: string;
}

export interface DreamsViewProps {
    config?: DreamsConfigForm;
    onConfigChange?: (patch: Partial<DreamsConfigForm>) => void;
    configDirty?: boolean;
    configSaving?: boolean;
    onSaveConfig?: () => void;
    onCancelConfig?: () => void;
    providerActivity?: AgentProviderWorkActivity[];
    providerActivityError?: string | null;
    onRefreshProviderActivity?: () => void;
}

/** Inline error for a minutes field, or null when it holds a whole number ≥ 1. */
export function dreamsMinutesError(value: string): string | null {
    const minutes = Number(value);
    return value.trim() !== '' && Number.isInteger(minutes) && minutes >= 1 ? null : tr('dreams.mustBeAtLeast1Minute');
}

function MinutesInput({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
    const error = dreamsMinutesError(value);
    return (
        <div>
            <AdminInputSuffix suffix="min">
                <input
                    id={id}
                    className="ar-input ar-input-sm"
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={value}
                    onChange={event => onChange(event.target.value)}
                    aria-invalid={error ? true : undefined}
                    aria-errormessage={error ? `${id}-error` : undefined}
                    data-testid={id}
                />
            </AdminInputSuffix>
            {error && <p id={`${id}-error`} className="ar-teams-error" role="alert" data-testid={`${id}-error`}>{error}</p>}
        </div>
    );
}

const DEFAULT_CONFIG: DreamsConfigForm = { enabled: false, provider: '', model: '', timeoutMinutes: '60', intervalMinutes: '5' };

export type DreamsSettingsCardProps = Pick<DreamsViewProps, 'onConfigChange' | 'configDirty' | 'configSaving' | 'onSaveConfig' | 'onCancelConfig'> & {
    config: DreamsConfigForm;
};

/** The global Dreams settings card (also listed by the admin settings search). */
export function DreamsSettingsCard({
    config,
    onConfigChange,
    configDirty,
    configSaving,
    onSaveConfig,
    onCancelConfig,
}: DreamsSettingsCardProps) {
    return (
        <SettingsCard
            title={'Dreams'}
            description={tr('dreams.idleTimeReflectionThatSurfacesOpt')}
            dirty={configDirty}
            saving={configSaving}
            saveDisabled={!!(dreamsMinutesError(config.intervalMinutes) || dreamsMinutesError(config.timeoutMinutes))}
            onSave={onSaveConfig}
            onCancel={onCancelConfig}
            data-testid="dreams-settings"
        >
            <AdminRow
                name={<><Tr k="dreams.enableDreamsExperimental" tags={{ span: <span className="ar-badge ar-badge-accent" /> }} /></>}
                hint={tr('dreams.enablesWorkspaceOptInReviewCards')}
            >
                <AdminToggle
                    checked={config.enabled === true}
                    onChange={enabled => onConfigChange?.({ enabled })}
                    data-testid="toggle-dreams-enabled"
                />
            </AdminRow>
            <AdminRow
                name={<><Tr k="dreams.idleCheckIntervalRestart" tags={{ span: <span className="ar-badge" /> }} /></>}
                hint={tr('dreams.howOftenTheServerChecksFor')}
            >
                <MinutesInput
                    id="dreams-idle-check-interval-minutes"
                    value={config.intervalMinutes}
                    onChange={intervalMinutes => onConfigChange?.({ intervalMinutes })}
                />
            </AdminRow>
            <AdminRow
                name={tr('dreams.defaultProvider')}
                hint={tr('dreams.providerUsedByAutomaticIdleDream')}
            >
                <AdminSeg
                    value={config.provider}
                    onChange={provider => onConfigChange?.({ provider })}
                    aria-label={tr('dreams.dreamsDefaultProvider')}
                    options={[
                        { value: '', label: tr('dreams.global'), testId: 'dreams-provider-global' },
                        { value: 'copilot', label: 'Copilot', testId: 'dreams-provider-copilot' },
                        { value: 'codex', label: 'Codex', testId: 'dreams-provider-codex' },
                        { value: 'claude', label: 'Claude', testId: 'dreams-provider-claude' },
                    ]}
                />
            </AdminRow>
            <AdminRow
                name={tr('dreams.defaultModel')}
                hint={tr('dreams.optionalModelOverrideForIdleDream')}
            >
                <input
                    id="dreams-default-model"
                    className="ar-input ar-input-sm"
                    type="text"
                    value={config.model}
                    onChange={event => onConfigChange?.({ model: event.target.value })}
                    placeholder={tr('dreams.providerDefault')}
                    data-testid="dreams-default-model"
                />
            </AdminRow>
            <AdminRow
                name={tr('dreams.runTimeout')}
                hint={tr('dreams.timeoutForEachReadOnlyAnalyzer')}
            >
                <MinutesInput
                    id="dreams-timeout-minutes"
                    value={config.timeoutMinutes}
                    onChange={timeoutMinutes => onConfigChange?.({ timeoutMinutes })}
                />
            </AdminRow>
        </SettingsCard>
    );
}

export function DreamsView({
    config = DEFAULT_CONFIG,
    onConfigChange,
    configDirty,
    configSaving,
    onSaveConfig,
    onCancelConfig,
    providerActivity = [],
    providerActivityError,
    onRefreshProviderActivity,
}: DreamsViewProps = {}) {
    return (
        <div className="aip-page" data-testid="dreams-admin-page">
            <div className="aip-page-head">
                <div>
                    <h2 className="ar-page-title">{'Dreams'}</h2>
                    <p className="ar-page-desc">
                        {tr('dreams.enableDreamsTuneTheIdleReflection')}
                    </p>
                </div>
                <span className="ar-badge ar-badge-accent"><span className="aip-dot" />{' '}{tr('dreams.restartAware')}</span>
            </div>

            <DreamsSettingsCard
                config={config}
                onConfigChange={onConfigChange}
                configDirty={configDirty}
                configSaving={configSaving}
                onSaveConfig={onSaveConfig}
                onCancelConfig={onCancelConfig}
            />

            <ProviderActivitySection
                activity={providerActivity}
                error={providerActivityError}
                onRefresh={onRefreshProviderActivity}
            />
        </div>
    );
}
