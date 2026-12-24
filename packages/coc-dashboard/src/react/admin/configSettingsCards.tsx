/** configSettingsCards — presentational cards for the AI behavior, Chat and Appearance settings pages. */
import { useEffect, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { AdminAdvanced, AdminInputSuffix, AdminRow, AdminSeg, AdminToggle, SourceBadge } from './adminControls';
import { LANGUAGES, type LanguageSetting } from '@plusplusoneplusplus/coc-shared/i18n';
import type { Theme, ToolCompactness } from './useAdminPreferencesForm';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';
import { useAdminServer } from './adminTarget';
import { getPromptAutocompleteStatus, type PromptAutocompleteStatus } from '../api/settings';
import { startLiveRead } from '../api/liveRead';
import { getSpaCocClientErrorMessage } from '../api/cocClient';

interface SourceProps {
    sources: Record<string, string>;
    isDefaultValue: (key: string) => boolean | undefined;
}

// ── Task limits ──────────────────────────────────────────────────────────
export interface AiExecutionCardProps extends SourceProps {
    configForm: Record<string, string>;
    setConfigForm: React.Dispatch<React.SetStateAction<Record<string, string>>>;
    dirty: boolean;
    saving: boolean;
    onSave: () => void;
    onCancel: () => void;
}

export function AiExecutionCard({ configForm, setConfigForm, dirty, saving, onSave, onCancel, sources, isDefaultValue }: AiExecutionCardProps) {
    return (
        <SettingsCard
            title={tr('admin.taskLimits')}
            dirty={dirty}
            saving={saving}
            onSave={onSave}
            onCancel={onCancel}
            data-testid="settings-ai-execution"
        >
            <AdminRow
                name={tr('admin.parallelism')}
                hint={tr('admin.numberOfParallelAiTasksRead')}
            >
                <input
                    id="admin-config-parallel"
                    type="number"
                    min={1}
                    className="ar-input ar-short"
                    value={configForm.parallel}
                    onChange={e => setConfigForm(f => ({ ...f, parallel: e.target.value }))}
                />
                <SourceBadge source={sources['parallel']} isDefault={isDefaultValue('parallel')} />
            </AdminRow>
            <AdminAdvanced>
                <AdminRow
                    name={tr('admin.timeout')}
                    hint={tr('admin.perTaskWallClockLimitLeave')}
                >
                    <AdminInputSuffix suffix="sec">
                        <input
                            id="admin-config-timeout"
                            type="number"
                            min={1}
                            placeholder="21600"
                            className="ar-input ar-short"
                            value={configForm.timeout}
                            onChange={e => setConfigForm(f => ({ ...f, timeout: e.target.value }))}
                        />
                    </AdminInputSuffix>
                    <SourceBadge source={sources['timeout']} isDefault={isDefaultValue('timeout')} />
                </AdminRow>
                <AdminRow
                    name={tr('admin.idleTimeout')}
                    hint={tr('admin.killsASessionAfterThisLong')}
                >
                    <AdminInputSuffix suffix="sec">
                        <input
                            id="admin-config-idle-timeout"
                            type="number"
                            min={1}
                            placeholder="3600"
                            className="ar-input ar-short"
                            value={configForm.idleTimeout ?? ''}
                            onChange={e => setConfigForm(f => ({ ...f, idleTimeout: e.target.value }))}
                        />
                    </AdminInputSuffix>
                    <SourceBadge source={sources['idleTimeout']} isDefault={isDefaultValue('idleTimeout')} />
                </AdminRow>
            </AdminAdvanced>
        </SettingsCard>
    );
}

// ── Suggestions & questions ─────────────────────────────────────────────────────────
export interface ChatExperienceCardProps extends SourceProps {
    chatFollowUpEnabled: boolean;
    setChatFollowUpEnabled: (v: boolean) => void;
    chatFollowUpCount: string;
    setChatFollowUpCount: (v: string) => void;
    chatAskUserEnabled: boolean;
    setChatAskUserEnabled: (v: boolean) => void;
    dirty: boolean;
    saving: boolean;
    onSave: () => void;
    onCancel: () => void;
}

export function ChatExperienceCard({
    chatFollowUpEnabled, setChatFollowUpEnabled,
    chatFollowUpCount, setChatFollowUpCount,
    chatAskUserEnabled, setChatAskUserEnabled,
    dirty, saving, onSave, onCancel, sources, isDefaultValue,
}: ChatExperienceCardProps) {
    return (
        <SettingsCard
            title={tr('admin.suggestionsQuestions')}
            dirty={dirty}
            saving={saving}
            onSave={onSave}
            onCancel={onCancel}
            data-testid="settings-chat"
        >
            <AdminRow
                name={tr('admin.followUpSuggestions')}
                hint={tr('admin.generateClickableNextQuestionChipsAfter')}
            >
                <SourceBadge source={sources['chat.followUpSuggestions.enabled']} isDefault={isDefaultValue('chat.followUpSuggestions.enabled')} />
                <AdminToggle
                    checked={chatFollowUpEnabled}
                    onChange={setChatFollowUpEnabled}
                    data-testid="toggle-chat-followup-enabled"
                />
            </AdminRow>
            <AdminRow
                name={tr('admin.numberOfSuggestions')}
                hint={tr('admin.n1To5')}
            >
                <input
                    type="number"
                    min={1}
                    max={5}
                    className="ar-input ar-short"
                    value={chatFollowUpCount}
                    onChange={e => setChatFollowUpCount(e.target.value)}
                    data-testid="input-chat-followup-count"
                />
                <SourceBadge source={sources['chat.followUpSuggestions.count']} isDefault={isDefaultValue('chat.followUpSuggestions.count')} />
            </AdminRow>
            <AdminRow
                name={tr('admin.askUserInteractiveQuestions')}
                hint={tr('admin.allowTheAiToPauseAnd')}
            >
                <SourceBadge source={sources['chat.askUser.enabled']} isDefault={isDefaultValue('chat.askUser.enabled')} />
                <AdminToggle
                    checked={chatAskUserEnabled}
                    onChange={setChatAskUserEnabled}
                    data-testid="toggle-chat-askuser-enabled"
                />
            </AdminRow>
        </SettingsCard>
    );
}

// ── Theme & chat display ─────────────────────────────────────────────────

export interface AppearanceCardProps extends SourceProps {
    theme: Theme;
    setTheme: (v: Theme) => void;
    languageSetting: LanguageSetting;
    setLanguageSetting: (v: LanguageSetting) => void;

    promptAutocompleteEnabled: boolean;
    setPromptAutocompleteEnabled: (v: boolean) => void;
    promptAutocompleteAiEnabled: boolean;
    setPromptAutocompleteAiEnabled: (v: boolean) => void;
    toolCompactness: ToolCompactness;
    setToolCompactness: (v: ToolCompactness) => void;
    dirty: boolean;
    saving: boolean;
    onSave: () => void;
    onCancel: () => void;
}

export function AppearanceCard({
    theme, setTheme,
    languageSetting, setLanguageSetting,

    promptAutocompleteEnabled, setPromptAutocompleteEnabled,
    promptAutocompleteAiEnabled, setPromptAutocompleteAiEnabled,
    toolCompactness, setToolCompactness,
    dirty, saving, onSave, onCancel, sources, isDefaultValue,
}: AppearanceCardProps) {
    const { client } = useAdminServer();
    const [status, setStatus] = useState<PromptAutocompleteStatus>({});
    useEffect(() => {
        setStatus({});
        if (!promptAutocompleteEnabled || !promptAutocompleteAiEnabled) {return;}
        let current = true;
        const reading = startLiveRead({
            inAdmin: true,
            everyMs: 10_000,
            read: async () => {
                try {
                    const status = await getPromptAutocompleteStatus(client);
                    if (current) {setStatus(status);}
                } catch (error) {
                    if (current) {setStatus({ error: getSpaCocClientErrorMessage(error, tr('admin.requestFailed')) });}
                }
            },
        });
        return () => { current = false; reading.stop(); };
    }, [client, promptAutocompleteEnabled, promptAutocompleteAiEnabled]);

    return (
        <SettingsCard
            title={tr('admin.themeLanguageChatDisplay')}
            dirty={dirty}
            saving={saving}
            onSave={onSave}
            onCancel={onCancel}
            data-testid="settings-appearance"
        >
            <AdminRow name={tr('admin.theme')} hint={tr('admin.colorSchemeForThisDeviceAuto')}>
                <select
                    className="ar-select ar-med"
                    value={theme}
                    onChange={e => setTheme(e.target.value as Theme)}
                    data-testid="pref-theme"
                >
                    <option value="auto">{tr('admin.auto')}</option>
                    <option value="light">{tr('admin.light')}</option>
                    <option value="dark">{tr('admin.dark')}</option>
                </select>
            </AdminRow>
            <AdminRow name={tr('admin.language')} hint={tr('admin.languageHint')} keywords="language 语言 中文 english">
                <select
                    className="ar-select ar-med"
                    value={languageSetting}
                    onChange={e => setLanguageSetting(e.target.value as LanguageSetting)}
                    aria-label={tr('admin.language')}
                    data-testid="pref-language"
                >
                    <option value="auto">{tr('admin.languageSystem')}</option>
                    {LANGUAGES.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
            </AdminRow>
            <AdminRow
                name={tr('admin.toolCallDetail')}
                hint={tr('admin.howMuchOfEachToolCall')}
            >
                <SourceBadge source={sources['toolCompactness']} isDefault={isDefaultValue('toolCompactness')} />
                <AdminSeg<ToolCompactness>
                    value={toolCompactness}
                    onChange={setToolCompactness}
                    aria-label={tr('admin.toolCallDetail')}
                    options={[
                        { value: 0, label: tr('admin.full'), testId: 'tool-compactness-full' },
                        { value: 1, label: tr('admin.compact'), testId: 'tool-compactness-compact' },
                        { value: 2, label: tr('admin.minimal'), testId: 'tool-compactness-minimal' },
                        { value: 3, label: tr('admin.whisper'), testId: 'tool-compactness-whisper' },
                    ]}
                />
            </AdminRow>
            <AdminRow
                name={tr('admin.suggestTextWhileTyping')}
                hint={tr('admin.showGrayAutocompleteTextInThe')}
            >
                <AdminToggle
                    checked={promptAutocompleteEnabled}
                    onChange={setPromptAutocompleteEnabled}
                    data-testid="pref-prompt-autocomplete-enabled"
                />
            </AdminRow>
            <AdminRow
                name={tr('admin.useAiForTypingSuggestions')}
                hint={<>
                    {tr('admin.writeTheSuggestionsWithAiFrom')}
                    {status.error
                        ? <div style={{ color: 'var(--ar-danger)' }} data-testid="prompt-autocomplete-error">{status.error}</div>
                        : status.model && <div data-testid="prompt-autocomplete-model">{tr('admin.typingSuggestionModel', { model: status.model })}</div>}
                </>}
            >
                <AdminToggle
                    checked={promptAutocompleteAiEnabled}
                    disabled={!promptAutocompleteEnabled}
                    onChange={setPromptAutocompleteAiEnabled}
                    data-testid="pref-prompt-autocomplete-ai-enabled"
                />
            </AdminRow>
        </SettingsCard>
    );
}
