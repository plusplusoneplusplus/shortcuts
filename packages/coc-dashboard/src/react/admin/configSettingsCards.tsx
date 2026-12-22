/** configSettingsCards — presentational cards for the AI behavior, Chat and Appearance settings pages. */
import { SettingsCard } from './SettingsCard';
import { AdminAdvanced, AdminInputSuffix, AdminRow, AdminSeg, AdminToggle, SourceBadge } from './adminControls';
import type { TaskCardDensity, Theme, ToolCompactness } from './useAdminPreferencesForm';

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
            title="Task limits"
            dirty={dirty}
            saving={saving}
            onSave={onSave}
            onCancel={onCancel}
            data-testid="settings-ai-execution"
        >
            <AdminRow
                name="Parallelism"
                hint="Number of parallel AI tasks. Read-write tasks always run sequentially."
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
                    name="Timeout"
                    hint="Per-task wall-clock limit. Leave blank for the 6-hour default."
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
                    name="Idle timeout"
                    hint="Kills a session after this long with no streaming activity. Leave blank for the 1-hour default. Copilot sessions only."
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
            title="Suggestions & questions"
            dirty={dirty}
            saving={saving}
            onSave={onSave}
            onCancel={onCancel}
            data-testid="settings-chat"
        >
            <AdminRow
                name="Follow-up suggestions"
                hint="Generate clickable next-question chips after each response."
            >
                <SourceBadge source={sources['chat.followUpSuggestions.enabled']} isDefault={isDefaultValue('chat.followUpSuggestions.enabled')} />
                <AdminToggle
                    checked={chatFollowUpEnabled}
                    onChange={setChatFollowUpEnabled}
                    data-testid="toggle-chat-followup-enabled"
                />
            </AdminRow>
            <AdminRow
                name="Number of suggestions"
                hint="1 to 5."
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
                name="Ask user (interactive questions)"
                hint="Allow the AI to pause and ask the user a question mid-task instead of guessing."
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
    historyGrouping: boolean;
    setHistoryGrouping: (v: boolean) => void;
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

    reposSidebarCollapsed, setReposSidebarCollapsed,
    htmlEmbedEnabled, setHtmlEmbedEnabled,
    promptAutocompleteEnabled, setPromptAutocompleteEnabled,
    promptAutocompleteAiEnabled, setPromptAutocompleteAiEnabled,
    taskCardDensity, setTaskCardDensity,
    historyGrouping, setHistoryGrouping,
    showReportIntent, setShowReportIntent,
    toolCompactness, setToolCompactness,
    dirty, saving, onSave, onCancel, sources, isDefaultValue,
}: AppearanceCardProps) {
    return (
        <SettingsCard
            title="Theme & chat display"
            dirty={dirty}
            saving={saving}
            onSave={onSave}
            onCancel={onCancel}
            data-testid="settings-appearance"
        >
            <AdminRow name="Theme" hint="Color scheme for this device. Auto follows the OS preference.">
                <select
                    className="ar-select ar-med"
                    value={theme}
                    onChange={e => setTheme(e.target.value as Theme)}
                    data-testid="pref-theme"
                >
                    <option value="auto">auto</option>
                    <option value="light">light</option>
                    <option value="dark">dark</option>
                </select>
            </AdminRow>
            <AdminRow
                name="Tool call detail"
                hint="How much of each tool call to show in chats."
            >
                <SourceBadge source={sources['toolCompactness']} isDefault={isDefaultValue('toolCompactness')} />
                <AdminSeg<ToolCompactness>
                    value={toolCompactness}
                    onChange={setToolCompactness}
                    aria-label="Tool call detail"
                    options={[
                        { value: 0, label: 'Full', testId: 'tool-compactness-full' },
                        { value: 1, label: 'Compact', testId: 'tool-compactness-compact' },
                        { value: 2, label: 'Minimal', testId: 'tool-compactness-minimal' },
                        { value: 3, label: 'Whisper', testId: 'tool-compactness-whisper' },
                    ]}
                />
            </AdminRow>
            <AdminRow
                name="Inline HTML previews"
                hint={<>Render local <span className="ar-mono">.html</span> links titled <span className="ar-mono">embed</span> as sandboxed chat previews.</>}
            >
                <AdminToggle
                    checked={htmlEmbedEnabled}
                    onChange={setHtmlEmbedEnabled}
                    data-testid="pref-html-embed-enabled"
                />
            </AdminRow>
            <AdminRow
                name="Suggest text while typing"
                hint="Show gray autocomplete text in the message box."
            >
                <AdminToggle
                    checked={promptAutocompleteEnabled}
                    onChange={setPromptAutocompleteEnabled}
                    data-testid="pref-prompt-autocomplete-enabled"
                />
            </AdminRow>
            <AdminRow
                name="Use AI for typing suggestions"
                hint="Write the suggestions with AI from your past messages in this workspace."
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
                    name="Repos sidebar collapsed"
                    hint="Whether the repos sidebar starts collapsed on load."
                >
                    <AdminToggle
                        checked={reposSidebarCollapsed}
                        onChange={setReposSidebarCollapsed}
                        data-testid="pref-repos-sidebar-collapsed"
                    />
                </AdminRow>
                <AdminRow
                    name="Task card density"
                    hint="Density of task cards in the activity tab."
                >
                    <SourceBadge source={sources['taskCardDensity']} isDefault={isDefaultValue('taskCardDensity')} />
                    <AdminSeg<TaskCardDensity>
                        value={taskCardDensity}
                        onChange={setTaskCardDensity}
                        aria-label="Task card density"
                        options={[
                            { value: 'compact', label: 'Compact', testId: 'task-card-density-compact' },
                            { value: 'dense', label: 'Dense', testId: 'task-card-density-dense' },
                        ]}
                    />
                </AdminRow>
                <AdminRow
                    name="History grouping"
                    hint="Group related plan and autopilot tasks together in the history list."
                >
                    <SourceBadge source={sources['historyGrouping']} isDefault={isDefaultValue('historyGrouping')} />
                    <AdminToggle
                        checked={historyGrouping}
                        onChange={setHistoryGrouping}
                        data-testid="toggle-history-grouping"
                    />
                </AdminRow>
                <AdminRow
                    name="Intent announcements"
                    hint="Show a short “I'm about to…” line above each tool call."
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
