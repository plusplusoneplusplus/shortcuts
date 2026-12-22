/** configSettingsCards — presentational cards for the AI behavior, Chat and Appearance settings pages. */
import { SettingsCard } from './SettingsCard';
import { AdminAdvanced, AdminInputSuffix, AdminRow, AdminSeg, AdminToggle, SourceBadge } from './adminControls';
import { LANGUAGES, type LanguageSetting } from '@plusplusoneplusplus/coc-shared/i18n';
import type { TaskCardDensity, Theme, ToolCompactness } from './useAdminPreferencesForm';
import { tr } from '../../i18n';
import { Tr } from '../../i18n/Tr';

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

    reposSidebarCollapsed: boolean;
    setReposSidebarCollapsed: (v: boolean) => void;
    htmlEmbedEnabled: boolean;
    setHtmlEmbedEnabled: (v: boolean) => void;
    promptAutocompleteEnabled: boolean;
    setPromptAutocompleteEnabled: (v: boolean) => void;
    promptAutocompleteAiEnabled: boolean;
    setPromptAutocompleteAiEnabled: (v: boolean) => void;
    taskCardDensity: TaskCardDensity;
    setTaskCardDensity: (v: TaskCardDensity) => void;
    showReportIntent: boolean;
    setShowReportIntent: (v: boolean) => void;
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

    reposSidebarCollapsed, setReposSidebarCollapsed,
    htmlEmbedEnabled, setHtmlEmbedEnabled,
    promptAutocompleteEnabled, setPromptAutocompleteEnabled,
    promptAutocompleteAiEnabled, setPromptAutocompleteAiEnabled,
    taskCardDensity, setTaskCardDensity,
    showReportIntent, setShowReportIntent,
    toolCompactness, setToolCompactness,
    dirty, saving, onSave, onCancel, sources, isDefaultValue,
}: AppearanceCardProps) {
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
                name={tr('admin.inlineHtmlPreviews')}
                hint={<><Tr k="admin.renderLocalHtmlLinksTitledEmbed" tags={{ span: <span className="ar-mono" /> }} /></>}
            >
                <AdminToggle
                    checked={htmlEmbedEnabled}
                    onChange={setHtmlEmbedEnabled}
                    data-testid="pref-html-embed-enabled"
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
                hint={tr('admin.writeTheSuggestionsWithAiFrom')}
            >
                <AdminToggle
                    checked={promptAutocompleteAiEnabled}
                    disabled={!promptAutocompleteEnabled}
                    onChange={setPromptAutocompleteAiEnabled}
                    data-testid="pref-prompt-autocomplete-ai-enabled"
                />
            </AdminRow>
            <AdminAdvanced>
                <AdminRow
                    name={tr('admin.reposSidebarCollapsed')}
                    hint={tr('admin.whetherTheReposSidebarStartsCollapsed')}
                >
                    <AdminToggle
                        checked={reposSidebarCollapsed}
                        onChange={setReposSidebarCollapsed}
                        data-testid="pref-repos-sidebar-collapsed"
                    />
                </AdminRow>
                <AdminRow
                    name={tr('admin.taskCardDensity')}
                    hint={tr('admin.densityOfTaskCardsInThe')}
                >
                    <SourceBadge source={sources['taskCardDensity']} isDefault={isDefaultValue('taskCardDensity')} />
                    <AdminSeg<TaskCardDensity>
                        value={taskCardDensity}
                        onChange={setTaskCardDensity}
                        aria-label={tr('admin.taskCardDensity')}
                        options={[
                            { value: 'compact', label: tr('admin.compact'), testId: 'task-card-density-compact' },
                            { value: 'dense', label: tr('admin.dense'), testId: 'task-card-density-dense' },
                        ]}
                    />
                </AdminRow>
                <AdminRow
                    name={tr('admin.intentAnnouncements')}
                    hint={tr('admin.showAShortImAboutTo')}
                >
                    <SourceBadge source={sources['showReportIntent']} isDefault={isDefaultValue('showReportIntent')} />
                    <AdminToggle
                        checked={showReportIntent}
                        onChange={setShowReportIntent}
                        data-testid="toggle-show-report-intent"
                    />
                </AdminRow>
            </AdminAdvanced>
        </SettingsCard>
    );
}
