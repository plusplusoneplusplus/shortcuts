import React, { useState, useMemo, useEffect } from 'react';
import './mcp-servers-redesign.css';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import type { Extension } from '@plusplusoneplusplus/coc-api';
import type { McpConfigScope, McpServerToolsResult, McpServerCreateRequest, McpServerUpdateRequest, McpDiscoveredTool, McpToolScope } from '@plusplusoneplusplus/coc-shared/coc';
import { isMcpToolEnabled } from './mcpToolsAllowList';
import {
    buildMcpServerListModel,
    describeServerSource,
    memberLabel,
    type DiscoveryState,
    type FilterTab,
    type InspectorTab,
    type McpAuthFlowState,
    type McpServerEntry,
    type McpServerSource,
    type McpServerSources,
} from './mcp-server-list-model';
import { useMcpServerInspectorController } from './useMcpServerInspectorController';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

export type {
    McpServerSource,
    McpServerEntry,
    McpServerSourceSection,
    McpServerSources,
} from './mcp-server-list-model';

interface McpServersPanelProps {
    workspaceId?: string;
    loading: boolean;
    error: string | null;
    saving: boolean;
    availableServers: McpServerEntry[];
    sources?: McpServerSources;
    /**
     * Canonical per-repo enabled-tools allow-list (server → enabled tool names),
     * owned by `useWorkspaceMcpConfigController`.
     */
    enabledMcpTools?: Record<string, string[]> | null;
    /**
     * Field-specific tool command from that owner. It patches ONLY
     * `enabledMcpTools`, so a tool save never carries a server-list snapshot.
     */
    onSaveEnabledMcpTools?: (next: Record<string, string[]>) => void;
    isEnabled: (name: string) => boolean;
    onToggle: (serverName: string, checked: boolean) => void;
    onRefresh?: () => void;
    /** Called after a server is added or deleted so the parent can refresh the list. */
    onMutate?: () => void;
    /**
     * Repo-group mode. Enablement and the per-tool allow-list still work — they live on the group workspace record
     * and its preferences file — but every affordance that edits a server *definition* (add, edit env/args, change
     * scope, delete) is dropped and replaced with a short hint.
     */
    groupMode?: boolean;
}

function ChevronIcon() {
    return (
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
            <path d="M6.22 3.22a.75.75 0 0 1 1.06 0l4.25 4.25a.75.75 0 0 1 0 1.06l-4.25 4.25a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L9.94 8 6.22 4.28a.75.75 0 0 1 0-1.06Z" />
        </svg>
    );
}

function SearchIcon14() {
    return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
            <path d="M10.68 11.74a6 6 0 0 1-7.92-8.62 6 6 0 0 1 8.62 7.92l3.04 3.04a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215ZM11.5 7a4.499 4.499 0 1 0-8.997 0A4.499 4.499 0 0 0 11.5 7Z" />
        </svg>
    );
}

function RefreshIcon14() {
    return (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
            <path d="M1.643 3.143.427 1.927A.25.25 0 0 0 0 2.104V5.75c0 .138.112.25.25.25h3.646a.25.25 0 0 0 .177-.427L2.715 4.215a6.5 6.5 0 1 1-1.18 4.458.75.75 0 1 0-1.493.154 8.001 8.001 0 1 0 1.6-5.684Z" />
        </svg>
    );
}

function PlusIcon({ size = 14 }: { size?: number }) {
    return (
        <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden>
            <path d="M7.75 2a.75.75 0 0 1 .75.75V7h4.25a.75.75 0 0 1 0 1.5H8.5v4.25a.75.75 0 0 1-1.5 0V8.5H2.75a.75.75 0 0 1 0-1.5H7V2.75A.75.75 0 0 1 7.75 2Z" />
        </svg>
    );
}

function ToggleSwitch({ checked, disabled, onChange, testId }: {
    checked: boolean;
    disabled?: boolean;
    onChange?: (checked: boolean) => void;
    testId?: string;
}) {
    return (
        <label className="mcp-switch">
            <input
                type="checkbox"
                checked={checked}
                disabled={disabled}
                onChange={e => onChange?.(e.target.checked)}
                data-testid={testId}
            />
            <span className="mcp-slider-bg" />
        </label>
    );
}

function memberSourceMeta(member: NonNullable<McpServerSources['members']>[number]): { meta: string; problem: boolean } {
    if (member.stale) {
        return { meta: member.staleReason === 'path-missing' ? tr('skills.unavailableRepoPathMissing') : tr('skills.unavailableRepoRemoved'), problem: true };
    }
    if (!member.success) return { meta: tr('skills.notLoadedError', { error: member.error ?? tr('skills.configCouldNotBeRead') }), problem: true };
    if (!member.fileExists) return { meta: tr('skills.noMcpConfig'), problem: false };
    const count = tr('skills.countServers', { count: member.servers.length });
    const disabled = member.disabledByMember.length
        ? ` · ${tr('skills.countDisabledInRepoSettings', { count: member.disabledByMember.length })}`
        : '';
    return { meta: `${count}${disabled}`, problem: false };
}

function SourcePathsCard({ sources, groupMode }: { sources?: McpServerSources; groupMode?: boolean }) {
    const paths = useMemo(() => {
        const items: { key: string; label: string; file: string; meta: string; problem?: boolean }[] = [];
        if (sources?.workspace && (!groupMode || sources.workspace.fileExists)) {
            const ws = sources.workspace;
            items.push({
                key: 'workspace',
                label: groupMode ? tr('skills.projectConfig') : tr('skills.repoConfig'),
                file: ws.configPath || '.vscode/mcp.json',
                meta: `${tr('skills.countServers', { count: ws.servers.length })}${groupMode ? '' : ` · ${tr('skills.checkedIn')}`}`,
            });
        }
        for (const member of groupMode ? sources?.members ?? [] : []) {
            const { meta, problem } = memberSourceMeta(member);
            items.push({
                key: `member:${member.workspaceId}`,
                label: memberLabel(member),
                file: member.configPath || '.vscode/mcp.json',
                meta,
                problem,
            });
        }
        if (sources?.global) {
            const gl = sources.global;
            items.push({
                key: 'global',
                label: tr('skills.userOverrides'),
                file: gl.configPath || '~/.copilot/mcp-config.json',
                meta: tr('skills.countServersLocalOnlyNotCommitted', { count: gl.servers.length }),
            });
        }
        return items;
    }, [sources, groupMode]);

    if (paths.length === 0) return null;

    return (
        <div className="mcp-paths">
            <div className="mcp-paths-header">
                <span>{tr('skills.configurationSources')}</span>
                <span className="mcp-hint">{tr('skills.countFiles', { count: paths.length })}</span>
            </div>
            {groupMode && sources?.membersError && (
                <div className="mcp-path-row" role="alert" data-testid="mcp-members-error">
                    <div className="mcp-path-body">
                        <div className="mcp-path-meta" style={{ color: 'var(--mcp-danger, #cf222e)' }}>
                            {tr('skills.memberReposCouldNotBeRead')}
                        </div>
                    </div>
                </div>
            )}
            {paths.map((p) => (
                <div className="mcp-path-row" key={p.key} data-testid={`mcp-source-${p.key}`}>
                    <div className="mcp-path-label">{p.label}</div>
                    <div className="mcp-path-body">
                        <div className="mcp-path-file">{p.file}</div>
                        <div className="mcp-path-meta" style={p.problem ? { color: 'var(--mcp-danger, #cf222e)' } : undefined}>{p.meta}</div>
                    </div>
                    <button className="mcp-path-open" type="button">{tr('skills.openFile')}</button>
                </div>
            ))}
        </div>
    );
}

function InspectorOverviewPane({ server, detail, groupMode }: { server: McpServerEntry; detail: Extension | null | 'loading'; groupMode?: boolean }) {
    const command = server.command || server.url || `npx -y @modelcontextprotocol/server-${server.name}`;
    const description = (detail && detail !== 'loading') ? detail.description : (server.description ?? '—');
    return (
        <div className="mcp-overview-grid">
            <dl className="mcp-kv">
                <dt>{tr('skills.serverName')}</dt><dd><code>{server.name}</code></dd>
                <dt>{tr('skills.description')}</dt><dd>{detail === 'loading' ? <span className="mcp-small">{tr('common.loading')}</span> : (description || '—')}</dd>
                <dt>{tr('skills.transport')}</dt><dd>{server.type}</dd>
                <dt>{tr('skills.command')}</dt><dd><code>{command}</code></dd>
                <dt>{tr('skills.source')}</dt><dd data-testid="mcp-overview-source">{describeServerSource(server, groupMode)}</dd>
            </dl>
            <div className="mcp-health">
                <h4>{tr('skills.health')}</h4>
                <div className="mcp-health-row">
                    <span className="mcp-label">{tr('skills.status')}</span>
                    <span className="mcp-val">—</span>
                </div>
                <div className="mcp-health-row">
                    <span className="mcp-label">{tr('skills.uptime')}</span>
                    <span className="mcp-val">—</span>
                </div>
                <div className="mcp-health-row">
                    <span className="mcp-label">{tr('skills.avgHandshake')}</span>
                    <span className="mcp-val">—</span>
                </div>
                <div className="mcp-health-row">
                    <span className="mcp-label">{tr('skills.toolCalls24h')}</span>
                    <span className="mcp-val">—</span>
                </div>
                <div className="mcp-health-row">
                    <span className="mcp-label">{tr('skills.errors24h')}</span>
                    <span className="mcp-val">—</span>
                </div>
                <div className="mcp-small">{tr('skills.healthMetricsComingSoon')}</div>
            </div>
        </div>
    );
}

/** Collapsible JSON view of a tool's input schema (display-only). */
function ToolSchema({ schema }: { schema: unknown }) {
    const [open, setOpen] = useState(false);
    if (schema === undefined || schema === null) return null;
    let json: string;
    try {
        json = JSON.stringify(schema, null, 2);
    } catch {
        json = String(schema);
    }
    return (
        <div className="mcp-tool-schema">
            <button
                type="button"
                className="mcp-tool-schema-toggle"
                onClick={() => setOpen(o => !o)}
                aria-expanded={open}
            >
                <span className={`mcp-tool-schema-chev${open ? ' open' : ''}`}><ChevronIcon /></span>
                {open ? tr('skills.hideInputSchema') : tr('skills.showInputSchema')}
            </button>
            {open && <pre className="mcp-source-pre mcp-tool-schema-pre">{json}</pre>}
        </div>
    );
}

function ToolRow({ tool, enabled, disabled, onToggle }: {
    tool: McpDiscoveredTool;
    enabled: boolean;
    disabled: boolean;
    onToggle: (enabled: boolean) => void;
}) {
    return (
        <div className={`mcp-tool-row${enabled ? '' : ' off'}`} data-tool={tool.name}>
            <div className="mcp-tool-head">
                <code className="mcp-tool-name">{tool.name}</code>
                <ToggleSwitch
                    checked={enabled}
                    disabled={disabled}
                    onChange={onToggle}
                    testId={`mcp-tool-toggle-${tool.name}`}
                />
            </div>
            {tool.description && <p className="mcp-tool-desc">{tool.description}</p>}
            <ToolSchema schema={tool.inputSchema} />
        </div>
    );
}

function InspectorToolsPane({
    enabled,
    result,
    discoveryState,
    discoveryError,
    allowEntry,
    saving,
    onToggleTool,
    onEnableAll,
    onDisableAll,
    onRefresh,
}: {
    enabled: boolean;
    result: McpServerToolsResult | undefined;
    discoveryState: DiscoveryState;
    discoveryError: string | null;
    allowEntry: string[] | undefined;
    saving: boolean;
    onToggleTool: (toolName: string, enabled: boolean) => void;
    onEnableAll: () => void;
    onDisableAll: () => void;
    onRefresh: () => void;
}) {
    const [query, setQuery] = useState('');

    if (!enabled) {
        return (
            <div className="mcp-empty-state" style={{ padding: '32px 0' }} data-testid="mcp-tools-disabled">
                {tr('skills.enableThisServerToDiscoverIts')}
            </div>
        );
    }

    const loading = (discoveryState === 'loading' || discoveryState === 'idle') && !result;
    if (loading) {
        return (
            <div className="mcp-empty-state" style={{ padding: '32px 0' }} data-testid="mcp-tools-loading">
                {tr('skills.discoveringTools')}
            </div>
        );
    }

    const errorMsg = result?.status === 'error'
        ? (result.error || tr('skills.connectionFailed'))
        : (!result && discoveryState === 'error' ? (discoveryError || tr('skills.discoveryFailed')) : undefined);
    if (errorMsg) {
        return (
            <div className="mcp-tools-pane" data-testid="mcp-tools-error">
                <div className="mcp-empty-state" style={{ color: 'var(--mcp-danger)', padding: '20px 0' }}>
                    {tr('skills.couldntConnectErrorMsg', { errorMsg })}
                </div>
                <div style={{ textAlign: 'center' }}>
                    <button className="mcp-btn sm" type="button" onClick={onRefresh}>
                        <RefreshIcon14 />{' '}{tr('common.retry')}
                    </button>
                </div>
            </div>
        );
    }

    const tools = result?.status === 'ok' ? result.tools : [];
    const q = query.trim().toLowerCase();
    const filtered = q
        ? tools.filter(t => t.name.toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q))
        : tools;
    const enabledCount = tools.filter(t => isMcpToolEnabled(allowEntry, t.name)).length;

    return (
        <div className="mcp-tools-pane" data-testid="mcp-tools-pane">
            <div className="mcp-tools-toolbar">
                <div className="mcp-search-wrap">
                    <SearchIcon14 />
                    <input
                        className="mcp-input"
                        type="text"
                        placeholder={tr('skills.filterTools')}
                        value={query}
                        onChange={e => setQuery(e.target.value)}
                        data-testid="mcp-tools-search"
                    />
                </div>
                <span className="mcp-small" data-testid="mcp-tools-enabled-count">{tr('skills.enabledCountCountEnabled', { enabledCount, count: tools.length })}</span>
                <div className="mcp-spacer" />
                <button
                    className="mcp-btn sm"
                    type="button"
                    disabled={saving || tools.length === 0}
                    onClick={onEnableAll}
                    data-testid="mcp-tools-enable-all"
                >
                    {tr('skills.enableAll')}
                </button>
                <button
                    className="mcp-btn sm"
                    type="button"
                    disabled={saving || tools.length === 0}
                    onClick={onDisableAll}
                    data-testid="mcp-tools-disable-all"
                >
                    {tr('skills.disableAll')}
                </button>
                <button className="mcp-btn sm" type="button" onClick={onRefresh} title={tr('skills.reDiscoverTools')} aria-label={tr('skills.reDiscoverTools')}>
                    <RefreshIcon14 />
                </button>
            </div>
            {tools.length === 0 ? (
                <div className="mcp-empty-state" style={{ padding: '24px 0' }} data-testid="mcp-tools-empty">
                    {tr('skills.thisServerExposesNoTools')}
                </div>
            ) : filtered.length === 0 ? (
                <div className="mcp-empty-state" style={{ padding: '24px 0' }}>
                    {tr('skills.noToolsMatchingQuery', { query })}
                </div>
            ) : (
                <div className="mcp-tool-list" data-testid="mcp-tool-list">
                    {filtered.map(tool => (
                        <ToolRow
                            key={tool.name}
                            tool={tool}
                            enabled={isMcpToolEnabled(allowEntry, tool.name)}
                            disabled={saving}
                            onToggle={(on) => onToggleTool(tool.name, on)}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

/** A server's tool scope from its GetExtension answer (unset means all tools). */
const toolScopeOf = (x: Extension): McpToolScope => (x.mcp?.toolScope || 'all') as McpToolScope;

function InspectorConfigPane({ server, detail, workspaceId, updateServer, migrateServer, deleteServer }: {
    server: McpServerEntry;
    detail: Extension | null | 'loading';
    workspaceId: string;
    updateServer: (serverName: string, request: McpServerUpdateRequest) => Promise<void>;
    migrateServer: (serverName: string, targetScope: McpConfigScope) => Promise<void>;
    deleteServer: (serverName: string) => Promise<void>;
}) {
    const loaded = detail && detail !== 'loading' ? detail : null;

    const [argsText, setArgsText] = useState('');
    const [argsSaving, setArgsSaving] = useState(false);
    const [argsError, setArgsError] = useState('');

    const [newEnvKey, setNewEnvKey] = useState('');
    const [newEnvValue, setNewEnvValue] = useState('');
    const [envSaving, setEnvSaving] = useState(false);
    const [envError, setEnvError] = useState('');

    const [toolScope, setToolScope] = useState<'all' | 'readonly' | 'allowlist'>('all');
    const [scopeSaving, setScopeSaving] = useState(false);

    const [configScope, setConfigScope] = useState<McpServerSource>('workspace');
    const [migrateSaving, setMigrateSaving] = useState(false);

    // Delete confirmation
    const [deleteConfirm, setDeleteConfirm] = useState(false);
    const [deleteSaving, setDeleteSaving] = useState(false);

    // Initialize from detail when loaded
    useEffect(() => {
        if (loaded) {
            setArgsText((loaded.mcp?.args ?? []).join('\n'));
            setToolScope(toolScopeOf(loaded));
            setConfigScope((loaded.mcp?.source || 'workspace') as McpServerSource);
        }
    }, [loaded]);

    const handleSaveArgs = async () => {
        if (!workspaceId) return;
        setArgsSaving(true);
        setArgsError('');
        try {
            const args = argsText.split('\n').map(s => s.trim()).filter(Boolean);
            await updateServer(server.name, { args });
        } catch (e) {
            setArgsError(getSpaCocClientErrorMessage(e, tr('skills.failedToSaveArgs')));
        } finally {
            setArgsSaving(false);
        }
    };

    const handleSaveToolScope = async (scope: 'all' | 'readonly' | 'allowlist') => {
        if (!workspaceId) return;
        setToolScope(scope);
        setScopeSaving(true);
        try {
            await updateServer(server.name, { toolScope: scope });
        } catch {
            // revert
            if (loaded) setToolScope(toolScopeOf(loaded));
        } finally {
            setScopeSaving(false);
        }
    };

    const handleMigrate = async (targetScope: 'global' | 'workspace') => {
        if (!workspaceId) return;
        const prevScope = configScope;
        setConfigScope(targetScope);
        setMigrateSaving(true);
        try {
            await migrateServer(server.name, targetScope);
        } catch {
            setConfigScope(prevScope);
        } finally {
            setMigrateSaving(false);
        }
    };

    const handleAddEnvVar = async () => {
        if (!workspaceId || !newEnvKey.trim()) return;
        setEnvSaving(true);
        setEnvError('');
        try {
            await updateServer(server.name, {
                env: { [newEnvKey.trim()]: newEnvValue },
            });
            setNewEnvKey('');
            setNewEnvValue('');
        } catch (e) {
            setEnvError(getSpaCocClientErrorMessage(e, tr('skills.failedToAddEnvVar')));
        } finally {
            setEnvSaving(false);
        }
    };

    const handleDelete = async () => {
        if (!workspaceId) return;
        setDeleteSaving(true);
        try {
            await deleteServer(server.name);
        } catch {
            setDeleteConfirm(false);
        } finally {
            setDeleteSaving(false);
        }
    };

    return (
        <div>
            <div className="mcp-config-section">
                <h4>{tr('skills.environmentVariables')}</h4>
                <p className="mcp-help">{tr('skills.valuesAreStoredInTheConfig')}</p>
                {detail === 'loading' ? (
                    <div className="mcp-small">{tr('common.loading')}</div>
                ) : (
                    <>
                        <table className="mcp-env-table">
                            <thead><tr><th style={{ width: '40%' }}>{tr('skills.key')}</th><th>{tr('skills.value')}</th></tr></thead>
                            <tbody>
                                {(loaded?.mcp?.envKeys ?? []).map(key => (
                                    <tr key={key}>
                                        <td><span className="mcp-env-key">{key}</span></td>
                                        <td><div className="mcp-env-val"><span className="mcp-secret">••••••••</span></div></td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                        <div style={{ display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                            <input
                                className="mcp-input"
                                style={{ fontFamily: 'var(--mcp-font-mono)', width: 160 }}
                                placeholder={tr('skills.key2')}
                                value={newEnvKey}
                                onChange={e => setNewEnvKey(e.target.value)}
                            />
                            <input
                                className="mcp-input"
                                style={{ fontFamily: 'var(--mcp-font-mono)', width: 180 }}
                                type="password"
                                placeholder={tr('skills.value2')}
                                value={newEnvValue}
                                onChange={e => setNewEnvValue(e.target.value)}
                            />
                            <button
                                className="mcp-btn sm"
                                type="button"
                                disabled={!newEnvKey.trim() || envSaving}
                                onClick={handleAddEnvVar}
                            >
                                <PlusIcon size={12} />{' '}{tr('common.add')}
                            </button>
                        </div>
                        {envError && <div className="mcp-small" style={{ color: 'var(--mcp-danger)', marginTop: 4 }}>{envError}</div>}
                    </>
                )}
            </div>

            <div className="mcp-config-section">
                <h4>{tr('skills.commandArguments')}</h4>
                <p className="mcp-help">{tr('skills.argumentsPassedToTheServerProcess')}</p>
                {detail === 'loading' ? (
                    <div className="mcp-small">{tr('common.loading')}</div>
                ) : (
                    <>
                        <textarea
                            className="mcp-input"
                            value={argsText}
                            onChange={e => setArgsText(e.target.value)}
                            placeholder={tr('skills.oneArgumentPerLine')}
                        />
                        <div style={{ display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' }}>
                            <button
                                className="mcp-btn sm"
                                type="button"
                                disabled={argsSaving}
                                onClick={handleSaveArgs}
                            >
                                {argsSaving ? tr('common.saving') : tr('skills.saveArgs')}
                            </button>
                            {argsError && <span className="mcp-small" style={{ color: 'var(--mcp-danger)' }}>{argsError}</span>}
                        </div>
                    </>
                )}
            </div>

            <div className="mcp-config-section">
                <h4>{tr('skills.allowedTools')}</h4>
                <p className="mcp-help">{tr('skills.restrictWhichToolsAgentsMayCall')}</p>
                {detail === 'loading' ? (
                    <div className="mcp-small">{tr('common.loading')}</div>
                ) : (
                    <div className="mcp-radio-group">
                        <label>
                            <input
                                type="radio"
                                name={`scope-${server.name}`}
                                checked={toolScope === 'all'}
                                disabled={scopeSaving}
                                onChange={() => handleSaveToolScope('all')}
                            />
                            {' '}<span><strong>{tr('skills.allTools')}</strong></span>
                        </label>
                        <label>
                            <input
                                type="radio"
                                name={`scope-${server.name}`}
                                checked={toolScope === 'readonly'}
                                disabled={scopeSaving}
                                onChange={() => handleSaveToolScope('readonly')}
                            />
                            {' '}<span><strong>{tr('skills.readOnly')}</strong> <span className="mcp-sub"><Tr k="skills.hideToolsTaggedWrite" tags={{ code: <code /> }} /></span></span>
                        </label>
                        <label>
                            <input
                                type="radio"
                                name={`scope-${server.name}`}
                                checked={toolScope === 'allowlist'}
                                disabled={scopeSaving}
                                onChange={() => handleSaveToolScope('allowlist')}
                            />
                            {' '}<span><strong>{tr('skills.allowList')}</strong> <span className="mcp-sub">{tr('skills.specifyToolsIndividually')}</span></span>
                        </label>
                    </div>
                )}
            </div>

            <div className="mcp-config-section">
                <h4>{tr('skills.scope')}</h4>
                <p className="mcp-help">{tr('skills.whereThisConfigurationApplies')}</p>
                {detail === 'loading' ? (
                    <div className="mcp-small">{tr('common.loading')}</div>
                ) : (
                    <div className="mcp-radio-group">
                        <label>
                            <input
                                type="radio"
                                name={`loc-${server.name}`}
                                checked={configScope === 'workspace'}
                                disabled={migrateSaving}
                                onChange={() => handleMigrate('workspace')}
                            />
                            {' '}<span><strong>{tr('skills.workspace2')}</strong> <span className="mcp-sub">{tr('skills.sharedViaConfigFile')}</span></span>
                        </label>
                        <label>
                            <input
                                type="radio"
                                name={`loc-${server.name}`}
                                checked={configScope === 'global'}
                                disabled={migrateSaving}
                                onChange={() => handleMigrate('global')}
                            />
                            {' '}<span><strong>{tr('skills.user')}</strong> <span className="mcp-sub">{tr('skills.onlyOnThisMachine')}</span></span>
                        </label>
                    </div>
                )}
            </div>

            <hr className="mcp-rule" />

            <div className="mcp-danger-zone">
                <h4>{tr('skills.removeServer')}</h4>
                <p><Tr k="skills.removingNameWillDeleteItsEntry" vars={{ name: server.name }} tags={{ code: <code /> }} /></p>
                {deleteConfirm ? (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <span className="mcp-small">{tr('skills.areYouSure')}</span>
                        <button
                            className="mcp-btn danger-outline"
                            type="button"
                            disabled={deleteSaving}
                            onClick={handleDelete}
                        >
                            {deleteSaving ? tr('skills.removing') : tr('skills.yesRemove')}
                        </button>
                        <button className="mcp-btn" type="button" onClick={() => setDeleteConfirm(false)}>{tr('common.cancel')}</button>
                    </div>
                ) : (
                    <button
                        className="mcp-btn danger-outline"
                        type="button"
                        onClick={() => setDeleteConfirm(true)}
                    >
                        {tr('skills.removeThisServer')}
                    </button>
                )}
            </div>
        </div>
    );
}

function InspectorSourcePane({ server, detail }: { server: McpServerEntry; detail: Extension | null | 'loading' }) {
    if (detail === 'loading') {
        return <div className="mcp-small" style={{ marginTop: 8 }}>{tr('common.loading')}</div>;
    }
    const json = detail
        ? JSON.stringify({ [server.name]: detail.mcp?.rawJson ?? {} }, null, 2)
        : JSON.stringify({
            [server.name]: {
                command: server.command || 'npx',
                type: server.type,
                ...(server.url ? { url: server.url } : {}),
            },
        }, null, 2);
    return (
        <div>
            <p className="mcp-small" style={{ marginTop: 0 }}>{tr('skills.thisIsTheRawJsonAs')}</p>
            <pre className="mcp-source-pre">{json}</pre>
        </div>
    );
}

function InspectorActivityPane() {
    return (
        <div className="mcp-empty-state" style={{ padding: '32px 0' }}>
            {tr('skills.activityLoggingComingSoon')}
        </div>
    );
}

function ServerInspector({ server, activeTab, onTabChange, detail, workspaceId, updateServer, migrateServer, deleteServer, tools, groupMode }: {
    server: McpServerEntry;
    activeTab: InspectorTab;
    onTabChange: (tab: InspectorTab) => void;
    detail: Extension | null | 'loading';
    workspaceId: string;
    updateServer: (serverName: string, request: McpServerUpdateRequest) => Promise<void>;
    migrateServer: (serverName: string, targetScope: McpConfigScope) => Promise<void>;
    deleteServer: (serverName: string) => Promise<void>;
    tools: {
        enabled: boolean;
        result: McpServerToolsResult | undefined;
        discoveryState: DiscoveryState;
        discoveryError: string | null;
        allowEntry: string[] | undefined;
        saving: boolean;
        onToggleTool: (toolName: string, enabled: boolean) => void;
        onEnableAll: () => void;
        onDisableAll: () => void;
        onRefresh: () => void;
    };
    groupMode?: boolean;
}) {
    const tabs: { id: InspectorTab; label: string }[] = [
        { id: 'overview', label: tr('skills.overview') },
        { id: 'tools', label: tr('skills.tools') },
        // The Configuration tab is nothing but writes into the server definition
        // (env, args, tool scope, scope migration, delete), so a group never gets it.
        ...(groupMode ? [] : [{ id: 'configuration' as InspectorTab, label: tr('skills.configuration') }]),
        { id: 'source', label: tr('skills.source') },
        { id: 'activity', label: tr('skills.activity') },
    ];
    // The inspector tab is remembered across rows, so a group could land on a tab
    // it no longer offers; fall back to Overview rather than rendering nothing.
    const effectiveTab: InspectorTab = groupMode && activeTab === 'configuration' ? 'overview' : activeTab;

    return (
        <div className="mcp-inspector">
            <div className="mcp-inspector-head">
                {tabs.map(tab => (
                    <button
                        key={tab.id}
                        className={`mcp-inspector-tab${effectiveTab === tab.id ? ' active' : ''}`}
                        onClick={() => onTabChange(tab.id)}
                        type="button"
                    >
                        {tab.label}
                    </button>
                ))}
            </div>
            <div className="mcp-inspector-body">
                {effectiveTab === 'overview' && <InspectorOverviewPane server={server} detail={detail} groupMode={groupMode} />}
                {effectiveTab === 'tools' && (
                    <InspectorToolsPane
                        enabled={tools.enabled}
                        result={tools.result}
                        discoveryState={tools.discoveryState}
                        discoveryError={tools.discoveryError}
                        allowEntry={tools.allowEntry}
                        saving={tools.saving}
                        onToggleTool={tools.onToggleTool}
                        onEnableAll={tools.onEnableAll}
                        onDisableAll={tools.onDisableAll}
                        onRefresh={tools.onRefresh}
                    />
                )}
                {effectiveTab === 'configuration' && (
                    <InspectorConfigPane
                        server={server}
                        detail={detail}
                        workspaceId={workspaceId}
                        updateServer={updateServer}
                        migrateServer={migrateServer}
                        deleteServer={deleteServer}
                    />
                )}
                {effectiveTab === 'source' && <InspectorSourcePane server={server} detail={detail} />}
                {effectiveTab === 'activity' && <InspectorActivityPane />}
            </div>
        </div>
    );
}

function AddServerCard({ workspaceId, addServer }: { workspaceId?: string; addServer: (request: McpServerCreateRequest) => Promise<void> }) {
    const [transport, setTransport] = useState<'stdio' | 'http' | 'sse'>('stdio');
    const [name, setName] = useState('');
    const [desc, setDesc] = useState('');
    const [command, setCommand] = useState('npx');
    const [argsText, setArgsText] = useState('');
    const [url, setUrl] = useState('');
    const [toolScope, setToolScope] = useState<'all' | 'readonly'>('all');
    const [scope, setScope] = useState<'workspace' | 'global'>('workspace');
    const [envRows, setEnvRows] = useState<{ key: string; value: string }[]>([{ key: '', value: '' }]);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');

    const handleAddEnvRow = () => setEnvRows(prev => [...prev, { key: '', value: '' }]);
    const handleEnvChange = (idx: number, field: 'key' | 'value', val: string) => {
        setEnvRows(prev => prev.map((r, i) => i === idx ? { ...r, [field]: val } : r));
    };
    const handleRemoveEnvRow = (idx: number) => setEnvRows(prev => prev.filter((_, i) => i !== idx));

    const handleAdd = async () => {
        if (!workspaceId || !name.trim()) return;
        setSaving(true);
        setError('');
        try {
            const envObj: Record<string, string> = {};
            for (const row of envRows) {
                if (row.key.trim()) envObj[row.key.trim()] = row.value;
            }
            await addServer({
                name: name.trim(),
                type: transport,
                command: transport === 'stdio' ? (command.trim() || undefined) : undefined,
                url: (transport === 'http' || transport === 'sse') ? (url.trim() || undefined) : undefined,
                args: transport === 'stdio' ? argsText.split('\n').map(s => s.trim()).filter(Boolean) : undefined,
                env: Object.keys(envObj).length > 0 ? envObj : undefined,
                description: desc.trim() || undefined,
                toolScope: toolScope !== 'all' ? toolScope : undefined,
                scope,
            });
            // Reset form
            setName(''); setDesc(''); setCommand('npx'); setArgsText(''); setUrl('');
            setEnvRows([{ key: '', value: '' }]); setToolScope('all'); setScope('workspace');
        } catch (e) {
            setError(getSpaCocClientErrorMessage(e, tr('skills.failedToAddServer')));
        } finally {
            setSaving(false);
        }
    };

    return (
        <div className="mcp-add-card" id="add">
            <div className="mcp-add-head">
                <PlusIcon size={16} />
                <h3>{tr('skills.connectANewMcpServer')}</h3>
                <span className="mcp-small">{tr('skills.pickATransportPointItAt')}</span>
            </div>
            <div className="mcp-add-body">
                <div className="mcp-field">
                    <label>{tr('skills.transport')}</label>
                    <span className="mcp-field-hint">{tr('skills.howTheAgentTalksToThis')}</span>
                    <div className="mcp-seg">
                        {(['stdio', 'http', 'sse'] as const).map(t => (
                            <button
                                key={t}
                                className={transport === t ? 'active' : ''}
                                type="button"
                                onClick={() => setTransport(t)}
                            >
                                {t === 'stdio' ? tr('skills.stdioLocalProcess') : t}
                            </button>
                        ))}
                    </div>
                </div>

                <div className="mcp-field-grid">
                    <div className="mcp-field">
                        <label htmlFor="srv-name">{tr('skills.serverName')}</label>
                        <span className="mcp-field-hint">{tr('skills.lowercaseNoSpacesUsedAsThe')}</span>
                        <input
                            id="srv-name"
                            className="mcp-input full"
                            placeholder={tr('skills.eGGithubPostgresInternalDocs')}
                            value={name}
                            onChange={e => setName(e.target.value)}
                        />
                    </div>
                    <div className="mcp-field">
                        <label htmlFor="srv-desc"><Tr k="skills.descriptionOptional" tags={{ span: <span className="mcp-small" style={{ fontWeight: 400 }} /> }} /></label>
                        <span className="mcp-field-hint">{tr('skills.shownInThisListAndIn')}</span>
                        <input
                            id="srv-desc"
                            className="mcp-input full"
                            placeholder={tr('skills.eGReadAccessToThe')}
                            value={desc}
                            onChange={e => setDesc(e.target.value)}
                        />
                    </div>
                </div>

                {transport === 'stdio' ? (
                    <>
                        <div className="mcp-field">
                            <label htmlFor="srv-cmd">{tr('skills.command')}</label>
                            <span className="mcp-field-hint">{tr('skills.theExecutableToRun')}</span>
                            <input
                                id="srv-cmd"
                                className="mcp-input full"
                                placeholder={tr('skills.npx')}
                                value={command}
                                onChange={e => setCommand(e.target.value)}
                            />
                        </div>
                        <div className="mcp-field">
                            <label htmlFor="srv-args">{tr('skills.arguments')}</label>
                            <span className="mcp-field-hint">{tr('skills.onePerLine')}</span>
                            <textarea
                                id="srv-args"
                                className="mcp-input"
                                placeholder={`-y\n@modelcontextprotocol/server-postgres\npostgres://readonly@db.example.com/app`}
                                value={argsText}
                                onChange={e => setArgsText(e.target.value)}
                            />
                        </div>
                    </>
                ) : (
                    <div className="mcp-field">
                        <label htmlFor="srv-url">{tr('skills.url')}</label>
                        <span className="mcp-field-hint">{tr('skills.theEndpointUrlForTheMcp')}</span>
                        <input
                            id="srv-url"
                            className="mcp-input full"
                            placeholder="https://mcp.example.com/api"
                            value={url}
                            onChange={e => setUrl(e.target.value)}
                        />
                    </div>
                )}

                <div className="mcp-field">
                    <label>{tr('skills.environmentVariables')}</label>
                    <span className="mcp-field-hint">{tr('skills.passedToTheServerProcess')}</span>
                    <table className="mcp-env-table">
                        <thead><tr><th style={{ width: '40%' }}>{tr('skills.key')}</th><th>{tr('skills.value')}</th><th style={{ width: 60 }} /></tr></thead>
                        <tbody>
                            {envRows.map((row, i) => (
                                <tr key={i}>
                                    <td>
                                        <input
                                            className="mcp-input"
                                            style={{ width: '100%', fontFamily: 'var(--mcp-font-mono)' }}
                                            placeholder="API_TOKEN"
                                            value={row.key}
                                            onChange={e => handleEnvChange(i, 'key', e.target.value)}
                                        />
                                    </td>
                                    <td>
                                        <input
                                            className="mcp-input"
                                            style={{ width: '100%', fontFamily: 'var(--mcp-font-mono)' }}
                                            type="password"
                                            placeholder={tr('skills.pasteSecret')}
                                            value={row.value}
                                            onChange={e => handleEnvChange(i, 'value', e.target.value)}
                                        />
                                    </td>
                                    <td>
                                        <button
                                            className="mcp-icon-btn"
                                            title={tr('common.remove')}
                                            type="button"
                                            onClick={() => handleRemoveEnvRow(i)}
                                        >×</button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                    <button className="mcp-btn sm" style={{ marginTop: 10 }} type="button" onClick={handleAddEnvRow}>
                        <PlusIcon size={12} />{' '}{tr('skills.addVariable')}
                    </button>
                </div>

                <div className="mcp-field-grid">
                    <div className="mcp-field">
                        <label>{tr('skills.allowedTools')}</label>
                        <span className="mcp-field-hint">{tr('skills.restrictWhichToolsThisServerCan')}</span>
                        <div className="mcp-radio-group">
                            <label>
                                <input
                                    type="radio"
                                    name="scope-new"
                                    checked={toolScope === 'all'}
                                    onChange={() => setToolScope('all')}
                                />
                                {' '}<span><strong>{tr('skills.allTools')}</strong></span>
                            </label>
                            <label>
                                <input
                                    type="radio"
                                    name="scope-new"
                                    checked={toolScope === 'readonly'}
                                    onChange={() => setToolScope('readonly')}
                                />
                                {' '}<span><strong>{tr('skills.readOnly')}</strong></span>
                            </label>
                        </div>
                    </div>
                    <div className="mcp-field">
                        <label>{tr('skills.whereShouldThisBeSaved')}</label>
                        <span className="mcp-field-hint">{tr('skills.workspaceConfigIsCheckedInAnd')}</span>
                        <div className="mcp-radio-group">
                            <label>
                                <input
                                    type="radio"
                                    name="loc-new"
                                    checked={scope === 'workspace'}
                                    onChange={() => setScope('workspace')}
                                />
                                {' '}<span><strong>{tr('skills.workspace2')}</strong> <span className="mcp-sub">{tr('skills.writesToTheRepoConfigFile')}</span></span>
                            </label>
                            <label>
                                <input
                                    type="radio"
                                    name="loc-new"
                                    checked={scope === 'global'}
                                    onChange={() => setScope('global')}
                                />
                                {' '}<span><strong>{tr('skills.justMe')}</strong> <span className="mcp-sub">{tr('skills.writesToTheUserOverrideFile')}</span></span>
                            </label>
                        </div>
                    </div>
                </div>
            </div>
            {error && <div className="mcp-small" style={{ color: 'var(--mcp-danger)', padding: '0 16px 8px' }}>{error}</div>}
            <div className="mcp-form-actions">
                <button
                    className="mcp-btn primary"
                    type="button"
                    disabled={!name.trim() || saving || !workspaceId}
                    onClick={handleAdd}
                >
                    {saving ? tr('skills.adding') : tr('skills.addServer')}
                </button>
            </div>
        </div>
    );
}

/**
 * Inline pill button next to a server name. Shows the auth call-to-action and
 * tracks the in-flight OAuth flow without needing a modal or extra navigation.
 *
 *   - No flow + needs auth   → "Authenticate"
 *   - starting               → "Starting…" (disabled)
 *   - authorizing            → "Authorizing…" with a re-open link
 *   - failed                 → "Try again" + error tooltip
 *   - completed (token good) → button collapses; status dot turns green on next refresh
 */
function AuthenticateButton({
    serverName,
    flow,
    reauthenticate,
    onClick,
}: {
    serverName: string;
    flow: McpAuthFlowState | undefined;
    reauthenticate: boolean;
    onClick: () => void;
}) {
    const label = (() => {
        if (!flow) {
            return reauthenticate ? tr('skills.reAuthenticate') : tr('skills.authenticate');
        }
        switch (flow.phase) {
            case 'starting': return tr('skills.starting');
            case 'authorizing': return tr('skills.authorizing');
            case 'completed': return tr('skills.authorized');
            case 'failed': return tr('skills.tryAgain');
        }
    })();
    const disabled = !!flow && (flow.phase === 'starting' || flow.phase === 'authorizing' || flow.phase === 'completed');
    const className = `mcp-auth-btn${flow?.phase === 'failed' ? ' error' : ''}${flow?.phase === 'authorizing' ? ' busy' : ''}`;
    const error = flow?.phase === 'failed' ? flow.error : undefined;

    return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 10 }}>
            <button
                type="button"
                className={className}
                onClick={onClick}
                disabled={disabled}
                title={error}
                data-testid={`mcp-auth-${serverName}`}
                style={{
                    padding: '2px 10px',
                    fontSize: 11,
                    fontWeight: 500,
                    borderRadius: 999,
                    border: '1px solid var(--mcp-border, #d0d7de)',
                    background: flow?.phase === 'failed' ? 'var(--mcp-danger-bg, #ffebe9)' : 'var(--mcp-accent-bg, rgba(91, 75, 219, 0.08))',
                    color: flow?.phase === 'failed' ? 'var(--mcp-danger, #cf222e)' : 'var(--mcp-accent, #5b4bdb)',
                    cursor: disabled ? 'default' : 'pointer',
                    opacity: disabled && flow?.phase !== 'authorizing' ? 0.7 : 1,
                }}
            >
                {label}
            </button>
            {flow?.phase === 'authorizing' && flow.authorizationUrl && (
                <a
                    href={flow.authorizationUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ fontSize: 11, color: 'var(--mcp-accent, #5b4bdb)' }}
                >
                    {tr('skills.openAgain')}
                </a>
            )}
            {error && (
                <span className="mcp-small" style={{ color: 'var(--mcp-danger, #cf222e)' }}>
                    {error}
                </span>
            )}
        </span>
    );
}

export function McpServersPanel({
    workspaceId = '',
    loading,
    error,
    saving,
    availableServers,
    sources,
    enabledMcpTools,
    onSaveEnabledMcpTools,
    isEnabled,
    onToggle,
    onRefresh,
    onMutate,
    groupMode,
}: McpServersPanelProps) {
    const [filterTab, setFilterTab] = useState<FilterTab>('all');
    const [searchQuery, setSearchQuery] = useState('');

    // Workspace-scoped state (detail cache, discovery, allow-list, OAuth flow, expanded row, inspector tab) plus
    // mutation actions all live in the controller so switching workspaces never reuses another repo's state.
    const controller = useMcpServerInspectorController(workspaceId, {
        enabledMcpTools,
        onSaveTools: onSaveEnabledMcpTools,
        toolsSaving: saving,
        onRefresh,
        onMutate,
    });

    const legacySources: McpServerSources | undefined = sources ?? (availableServers.length > 0 ? {
        global: {
            configPath: '~/.copilot/mcp-config.json',
            fileExists: true,
            success: true,
            servers: availableServers,
        },
        workspace: {
            configPath: '.vscode/mcp.json',
            fileExists: false,
            success: true,
            servers: [],
        },
    } : undefined);

    const { discovery, discoveryState, discoveryError, toolsAllowList, authFlow } = controller;
    const model = useMemo(() => buildMcpServerListModel({
        servers: availableServers,
        isEnabled,
        filterTab,
        searchQuery,
        discovery,
        discoveryState,
        toolsAllowList,
        authFlow,
        groupMode,
    }), [availableServers, isEnabled, filterTab, searchQuery, discovery, discoveryState, toolsAllowList, authFlow, groupMode]);
    const { counts, rows } = model;

    if (loading) {
        return (
            <div className="mcp-servers-redesign">
                <div className="mcp-page-header">
                    <h2 className="mcp-page-title">{tr('skills.mcpServers')}</h2>
                </div>
                <div className="mcp-empty-state">{tr('common.loading')}</div>
            </div>
        );
    }

    if (error) {
        return (
            <div className="mcp-servers-redesign">
                <div className="mcp-page-header">
                    <h2 className="mcp-page-title">{tr('skills.mcpServers')}</h2>
                </div>
                <div className="mcp-empty-state" style={{ color: 'var(--mcp-danger)' }}>{error}</div>
            </div>
        );
    }

    return (
        <div className="mcp-servers-redesign" data-testid="mcp-servers-panel">
            <div className="mcp-page-header">
                <h2 className="mcp-page-title">{tr('skills.mcpServers')}</h2>
            </div>

            {/* Configuration sources */}
            <SourcePathsCard sources={legacySources} groupMode={groupMode} />

            <div className="mcp-toolbar">
                <div className="mcp-seg" role="tablist">
                    {([
                        ['all', tr('skills.allCount', { count: counts.all })],
                        ['active', tr('skills.activeCount', { count: counts.active })],
                        ['auth', tr('skills.needsAuthAuth', { auth: counts.auth })],
                        ['disabled', tr('skills.disabledCount', { count: counts.disabled })],
                    ] as [FilterTab, string][]).map(([tab, label]) => (
                        <button
                            key={tab}
                            className={filterTab === tab ? 'active' : ''}
                            onClick={() => setFilterTab(tab)}
                            type="button"
                        >
                            {label.split(' ').slice(0, -1).join(' ')}{' '}
                            <span className="mcp-small">{label.split(' ').pop()}</span>
                        </button>
                    ))}
                </div>
                <div className="mcp-search-wrap">
                    <SearchIcon14 />
                    <input
                        className="mcp-input"
                        type="text"
                        placeholder={tr('skills.findAServer')}
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                    />
                </div>
                <div className="mcp-spacer" />
                {onRefresh && (
                    <button
                        className="mcp-btn"
                        onClick={() => { onRefresh(); controller.refetchTools(true); }}
                        disabled={loading}
                        type="button"
                    >
                        <RefreshIcon14 />{' '}{tr('skills.refreshStatus')}
                    </button>
                )}
                {!groupMode && (
                    <a className="mcp-btn primary" href="#add">
                        <PlusIcon />{' '}{tr('skills.newServer')}
                    </a>
                )}
            </div>

            <div className="mcp-server-list" data-testid="mcp-server-list">
                {rows.length === 0 ? (
                    <div className="mcp-empty-state">
                        {searchQuery ? tr('skills.noServersMatchingSearchQuery', { searchQuery }) : tr('skills.noMcpServersConfigured')}
                    </div>
                ) : (
                    rows.map(row => {
                        const { server, enabled, isOverridden, status, description, transportCls, sourcePill, toolCount, flow, showAuthBtn } = row;
                        const isExpanded = controller.expandedServer === server.name;

                        return (
                            <React.Fragment key={server.name}>
                                <div
                                    className={`mcp-row-server${isExpanded ? ' expanded' : ''}`}
                                    data-name={server.name}
                                >
                                    <button
                                        className="mcp-chev"
                                        onClick={() => controller.toggleExpand(server.name)}
                                        type="button"
                                        aria-label={`${isExpanded ? tr('common.collapse') : tr('common.expand')} ${server.name}`}
                                    >
                                        <ChevronIcon />
                                    </button>
                                    <div className="mcp-name-cell">
                                        <span className={`mcp-dot ${status}`} title={status} />
                                        <strong className="mcp-server-name" style={!enabled ? { color: 'var(--mcp-fg-muted)' } : undefined}>
                                            {server.name}
                                        </strong>
                                        {description && <span className="mcp-server-desc">— {description}</span>}
                                        {showAuthBtn && (
                                            <AuthenticateButton
                                                serverName={server.name}
                                                flow={flow}
                                                reauthenticate={status === 'ok'}
                                                onClick={() => controller.authenticate(server.name, status === 'ok' || status === 'auth')}
                                            />
                                        )}
                                    </div>
                                    <div className="mcp-meta"><span className={`mcp-pill ${transportCls}`}>{server.type}</span></div>
                                    <div className="mcp-meta"><span className={`mcp-pill ${sourcePill.cls}`} title={sourcePill.title} data-testid={`mcp-source-pill-${server.name}`}>{sourcePill.label}</span></div>
                                    <div className="mcp-tools-count" title={toolCount.title} data-testid={`mcp-tools-count-${server.name}`}>{toolCount.text}</div>
                                    <ToggleSwitch
                                        checked={!isOverridden && enabled}
                                        disabled={saving || isOverridden}
                                        onChange={(checked) => onToggle(server.name, checked)}
                                        testId={`mcp-toggle-${server.name}`}
                                    />
                                </div>
                                {isExpanded && (
                                    <ServerInspector
                                        server={server}
                                        activeTab={controller.inspectorTab}
                                        onTabChange={controller.setInspectorTab}
                                        detail={controller.getDetail(server.name)}
                                        workspaceId={workspaceId}
                                        updateServer={controller.updateServer}
                                        migrateServer={controller.migrateServer}
                                        deleteServer={controller.deleteServer}
                                        tools={{
                                            enabled: enabled && !isOverridden,
                                            result: discovery[server.name],
                                            discoveryState,
                                            discoveryError,
                                            allowEntry: toolsAllowList[server.name],
                                            saving: controller.toolsSaving,
                                            onToggleTool: (toolName, on) => controller.toggleTool(server.name, toolName, on),
                                            onEnableAll: () => controller.enableAllTools(server.name),
                                            onDisableAll: () => controller.disableAllTools(server.name),
                                            onRefresh: () => controller.refetchTools(true),
                                        }}
                                        groupMode={groupMode}
                                    />
                                )}
                            </React.Fragment>
                        );
                    })
                )}
            </div>

            {/* Add server card — a group has no repo to hold a server definition. */}
            {groupMode ? (
                <div className="mcp-empty-state" data-testid="mcp-group-readonly-hint" style={{ padding: '16px 0' }}>
                    {tr('skills.aProjectHasNoRepositoryCheckout2')}
                </div>
            ) : (
                <AddServerCard
                    workspaceId={workspaceId}
                    addServer={controller.addServer}
                />
            )}

            <div className="mcp-footer">
                <p className="mcp-small">
                    {tr('skills.learnMoreAbout')}{' '}<button className="mcp-link" type="button">{tr('skills.theModelContextProtocol')}</button>{' '}{tr('skills.orBrowseThe')}{' '}<button className="mcp-link" type="button">{tr('skills.mcpServerRegistry')}</button>.
                </p>
            </div>
        </div>
    );
}
