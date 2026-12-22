/**
 * Registry-driven feature setting cards.
 *
 * All state and the save/cancel behaviour live in `useAdminFeatureSettings`; these components only render and report
 * edits back up. Rows are `AdminRow`s, so the admin settings search filters them.
 */
import { useId } from 'react';
import { SettingsCard } from './SettingsCard';
import { AdminAdvanced, AdminRow, AdminToggle, SourceBadge } from './adminControls';
import { FEATURE_CARD_GROUPS, getFeatureCardSettings } from '@plusplusoneplusplus/coc-shared/coc';
import type { AdminSettingDefinition, FeatureGroupSpec, FeatureSettingTab } from '@plusplusoneplusplus/coc-shared/coc';
import { highlightSettingsTerms, useAdminSettingsSearch } from './adminSettingsSearch';
import type { FeatureValues } from './useAdminFeatureSettings';
import { settingGroupHeading, translateSetting } from './settingText';
import { AdminWorkspaceSelect } from './AdminWorkspaceSelect';
import { AdminSkillSelect } from './AdminSkillSelect';
import { tr } from '../../i18n';

const FEATURE_BADGES: Record<string, { className: string; label: string }> = {
    restart: { className: 'ar-badge ar-badge-warning', label: tr('admin.restart') },
    experimental: { className: 'ar-badge ar-badge-accent', label: tr('admin.experimental') },
    preview: { className: 'ar-badge ar-badge-accent', label: tr('admin.preview') },
};

/**
 * Badge to render next to a feature's label, or undefined for none.
 *
 * A feature that ships enabled is no longer experimental in practice, so the "Experimental" pill is suppressed once
 * its default flips to `true`. Other badges are unaffected: 'restart' describes how the setting applies rather than
 * how mature it is, and 'preview' is set deliberately per feature.
 */
export function resolveFeatureBadge(def: AdminSettingDefinition) {
    const badge = def.ui?.badge;
    if (!badge) return undefined;
    if (badge === 'experimental' && def.default === true) return undefined;
    return FEATURE_BADGES[badge];
}

/**
 * Short label for a setting's built-in default ("on", "off", or a select
 * option's label), or undefined when it has no compact form.
 */
export function describeFeatureDefault(def: AdminSettingDefinition): string | undefined {
    if (def.value.kind === 'boolean') return def.default === true ? tr('admin.defaultOn') : tr('admin.defaultOff');
    const control = def.ui?.control;
    if (control?.type === 'select') {
        return control.options.find(option => option.value === (def.default ?? ''))?.label;
    }
    return undefined;
}

interface FeatureSettingRowProps {
    def: AdminSettingDefinition;
    /** Heading of the row's group; searchable alongside the config key. */
    groupHeading: string;
    featureValues: FeatureValues;
    setFeatureValues: React.Dispatch<React.SetStateAction<FeatureValues>>;
    sources: Record<string, string>;
    isDefaultValue: (key: string) => boolean | undefined;
    /** Placeholder that replaces the registry's static one (e.g. a path under the real data dir). */
    placeholder?: string;
}

/** `<dataDir>/<name>` in the server's own path style, or undefined without a data dir. */
export function dataDirPath(dataDir: string | undefined, name: string): string | undefined {
    if (!dataDir) return undefined;
    const sep = dataDir.includes('\\') && !dataDir.includes('/') ? '\\' : '/';
    return dataDir.replace(/[\\/]+$/, '') + sep + name;
}

/** One registry-driven toggle/select row (label, badge, source badge, control). */
function FeatureSettingRow({ def, groupHeading, featureValues, setFeatureValues, sources, isDefaultValue, placeholder }: FeatureSettingRowProps) {
    const ui = def.ui!;
    const { terms } = useAdminSettingsSearch();
    const badge = resolveFeatureBadge(def);
    const defaultLabel = describeFeatureDefault(def);
    const id = useId();
    const hintId = `${id}-hint`;
    const errorId = `${id}-error`;
    const promptInvalid = def.key === 'teamsOutboundCompliance.prompt'
        && featureValues['features.teamsOutboundCompliance'] === true
        && !String(featureValues[def.key] ?? '').trim();
    const label = highlightSettingsTerms(ui.label, terms);
    const name = badge
        ? <>{label} <span className={badge.className}>{badge.label}</span></>
        : label;
    return (
        <AdminRow
            name={name}
            hint={<span id={hintId}>{highlightSettingsTerms(ui.hint, terms)}</span>}
            keywords={`${ui.label} ${ui.hint} ${groupHeading} ${def.key}`}
        >
            {defaultLabel !== undefined && (featureValues[def.key] ?? '') !== (def.default ?? '') && (
                <span className="ar-default-chip" title={tr('admin.builtInDefault')}>{tr('admin.defaultDefaultLabel', { defaultLabel })}</span>
            )}
            <SourceBadge source={sources[def.key]} isDefault={isDefaultValue(def.key)} />
            {ui.control?.type === 'select' ? (
                <select
                    className="ar-select ar-med"
                    value={String(featureValues[def.key] ?? '')}
                    onChange={e => setFeatureValues(prev => ({ ...prev, [def.key]: e.target.value }))}
                    data-testid={ui.testId}
                    aria-label={ui.label}
                >
                    {ui.control.options.map(option => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                </select>
            ) : ui.control?.type === 'textarea' ? (
                <div style={{ width: '100%' }}>
                    <textarea
                        className="ar-input"
                        rows={5}
                        value={String(featureValues[def.key] ?? '')}
                        onChange={e => setFeatureValues(prev => ({ ...prev, [def.key]: e.target.value }))}
                        data-testid={ui.testId}
                        aria-label={ui.label}
                        aria-invalid={promptInvalid || undefined}
                        aria-describedby={promptInvalid ? `${hintId} ${errorId}` : hintId}
                        style={{ width: '100%', resize: 'vertical', fontFamily: 'inherit' }}
                    />
                    {promptInvalid && (
                        <p id={errorId} className="ar-teams-error" role="alert">
                            {tr('admin.aNonblankDecisionPromptIsRequired')}
                        </p>
                    )}
                </div>
            ) : ui.control?.type === 'text' ? (
                <input
                    type="text"
                    className="ar-input"
                    value={String(featureValues[def.key] ?? '')}
                    placeholder={placeholder ?? ui.control.placeholder}
                    onChange={e => setFeatureValues(prev => ({ ...prev, [def.key]: e.target.value }))}
                    data-testid={ui.testId}
                    aria-label={ui.label}
                    aria-describedby={hintId}
                    spellCheck={false}
                    style={{ width: '100%' }}
                />
            ) : ui.control?.type === 'number' ? (
                <input
                    type="number"
                    className="ar-input ar-short"
                    value={featureValues[def.key] === undefined ? '' : String(featureValues[def.key])}
                    min={ui.control.min}
                    step={1}
                    onChange={e => {
                        const raw = e.target.value;
                        const next = raw === '' ? undefined : Number(raw);
                        setFeatureValues(prev => ({ ...prev, [def.key]: next !== undefined && Number.isFinite(next) ? next : prev[def.key] }));
                    }}
                    data-testid={ui.testId}
                    aria-label={ui.label}
                    aria-describedby={hintId}
                />
            ) : ui.control?.type === 'workspace' ? (
                <AdminWorkspaceSelect
                    includeRepoGroups={ui.control.includeRepoGroups}
                    value={String(featureValues[def.key] ?? '')}
                    onChange={value => setFeatureValues(prev => ({ ...prev, [def.key]: value }))}
                    label={ui.label}
                    data-testid={ui.testId}
                />
            ) : ui.control?.type === 'skill' ? (
                <AdminSkillSelect
                    workspaceId={String(featureValues[ui.control.workspaceKey] ?? '')}
                    value={String(featureValues[def.key] ?? '')}
                    onChange={value => setFeatureValues(prev => ({ ...prev, [def.key]: value }))}
                    label={ui.label}
                    data-testid={ui.testId}
                />
            ) : (
                <AdminToggle
                    checked={featureValues[def.key] === true}
                    onChange={checked => setFeatureValues(prev => ({ ...prev, [def.key]: checked }))}
                    data-testid={ui.testId}
                    aria-label={ui.label}
                />
            )}
        </AdminRow>
    );
}

export interface TabFeatureSettingsCardProps {
    tab: FeatureSettingTab;
    featureValues: FeatureValues;
    setFeatureValues: React.Dispatch<React.SetStateAction<FeatureValues>>;
    dirty: boolean;
    saving: boolean;
    onSave: () => void;
    onCancel: () => void;
    sources: Record<string, string>;
    isDefaultValue: (key: string) => boolean | undefined;
    title?: string;
    description?: string;
    'data-testid'?: string;
    /** Per-key placeholders that replace the registry's static ones. */
    placeholders?: Record<string, string>;
}

/**
 * Registry-driven "Features" section for a settings tab. Lists only toggles placed on `tab`, with group headings
 * shown when the tab spans more than one `FEATURE_CARD_GROUPS` group, and `ui.advanced` rows folded at the end.
 */
export function TabFeatureSettingsCard({
    tab,
    featureValues,
    setFeatureValues,
    dirty,
    saving,
    onSave,
    onCancel,
    sources,
    isDefaultValue,
    title = tr('admin.features'),
    description = tr('admin.optionalFeaturesForThisArea'),
    'data-testid': dataTestId = `settings-tab-features-${tab}`,
    placeholders,
}: TabFeatureSettingsCardProps) {
    const groups = FEATURE_CARD_GROUPS
        .map(group => ({
            group,
            defs: getFeatureCardSettings(group.id, tab).map(translateSetting).filter(def => {
                const dependsOn = def.ui!.dependsOn;
                return !(def.key === 'teamsIc3OwnCommands.workspaceId' || def.key === 'teamsReactionDelegation.workspaceId')
                    && (!dependsOn || featureValues[dependsOn] === true);
            }),
        }))
        .filter(entry => entry.defs.length > 0);
    if (groups.length === 0) return null;
    const everyday = groups
        .map(({ group, defs }) => ({ group, defs: defs.filter(def => !def.ui!.advanced) }))
        .filter(entry => entry.defs.length > 0);
    const advanced = groups.flatMap(({ group, defs }) => defs.filter(def => def.ui!.advanced).map(def => ({ group, def })));
    const renderRow = (group: FeatureGroupSpec, def: AdminSettingDefinition) => (
        <FeatureSettingRow
            key={def.key}
            def={def}
            groupHeading={settingGroupHeading(group)}
            featureValues={featureValues}
            setFeatureValues={setFeatureValues}
            sources={sources}
            isDefaultValue={isDefaultValue}
            placeholder={placeholders?.[def.key]}
        />
    );

    return (
        <SettingsCard
            title={title}
            description={description}
            dirty={dirty}
            saving={saving}
            onSave={onSave}
            onCancel={onCancel}
            data-testid={dataTestId}
        >
            {everyday.map(({ group, defs }) => (
                <div className="ar-feature-group" key={group.id} id={`${tab}-group-${group.id}`} data-testid={`${tab}-group-${group.id}`}>
                    {everyday.length > 1 && <div className="ar-feature-group-head">{settingGroupHeading(group)}</div>}
                    {defs.map(def => renderRow(group, def))}
                </div>
            ))}
            {advanced.length > 0 && (
                <AdminAdvanced data-testid={`${tab}-advanced`}>
                    {advanced.map(({ group, def }) => renderRow(group, def))}
                </AdminAdvanced>
            )}
        </SettingsCard>
    );
}
