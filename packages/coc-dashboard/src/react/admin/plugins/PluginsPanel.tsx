/**
 * Admin > Plugins: Claude Code and Copilot plugins managed by CoC.
 *
 * Three views: Installed (global on/off, update, remove), Marketplaces (add a
 * GitHub repo, refresh, remove) and Browse (search every added marketplace,
 * install). GitHub fetches use the connected account picked for each repo, so
 * private marketplaces work once an account with access is connected. While
 * the `plugins.enabled` flag is off the server answers 404 and the page says
 * where to turn it on.
 */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { SettingsCard } from '../SettingsCard';
import { AdminToggle } from '../adminControls';
import { useAdminServer } from '../adminTarget';
import { SkillsView } from '../../features/skills/SkillsView';
import { listGlobalSkills } from '../../features/skills/skillExtensions';
import { isPluginsOff, pluginsApi, type CatalogEntryView, type InstalledPluginView, type MarketplaceView, type PluginsApi, type PluginsState } from './pluginsApi';
import { componentSummary, filterCatalog, isGloballyOn, marketplaceSourceLabel, runsCode, suggestedMarketplaces, updateLabel, versionLabel } from './pluginsModel';

type View = 'installed' | 'marketplaces' | 'browse';

const VIEWS: Array<{ id: View; label: string }> = [
    { id: 'installed', label: 'Installed' },
    { id: 'marketplaces', label: 'Marketplaces' },
    { id: 'browse', label: 'Browse' },
];

interface PluginsPanelProps {
    addToast: (msg: string, kind: 'success' | 'error') => void;
}

const TRUST_WARNING = 'Plugins can run hooks, MCP servers and programs on this machine with your permissions. Only install plugins you trust.';
const GLOBAL_SKILLS_PLUGIN_ID = 'global@coc';

export function PluginsPanel({ addToast }: PluginsPanelProps) {
    const server = useAdminServer();
    const api = useMemo(() => pluginsApi(server.client), [server.client]);
    const [state, setState] = useState<PluginsState | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [view, setView] = useState<View>('installed');

    const refresh = useCallback(async () => {
        try {
            setState(await api.list());
            setDisabled(false);
            setLoadError(null);
        } catch (err) {
            if (isPluginsOff(err)) setDisabled(true);
            else setLoadError(getSpaCocClientErrorMessage(err, 'Could not load plugins'));
        }
    }, [api]);
    useEffect(() => { void refresh(); }, [refresh]);

    const run = useCallback(async (action: () => Promise<unknown>, success?: string): Promise<boolean> => {
        try {
            await action();
            await refresh();
            if (success) addToast(success, 'success');
            return true;
        } catch (err) {
            addToast(getSpaCocClientErrorMessage(err, 'Something went wrong'), 'error');
            return false;
        }
    }, [refresh, addToast]);

    if (disabled) {
        return (
            <SettingsCard title="Plugins" badge="experimental" data-testid="plugins-disabled"
                description="Turn on Plugins in Configure > Features to install Claude Code and Copilot plugins.">
                <p className="ar-hint">Plugins are off on this server.</p>
            </SettingsCard>
        );
    }
    if (loadError) return <p className="ar-teams-error" role="alert" data-testid="plugins-load-error">{loadError}</p>;
    if (!state) return <p className="ar-hint" data-testid="plugins-loading">Loading plugins…</p>;

    const installedCount = state.plugins.filter(p => p.id !== GLOBAL_SKILLS_PLUGIN_ID).length;

    return (
        <div data-testid="plugins-panel">
            <div role="tablist" aria-label="Plugins views" style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
                {VIEWS.map(v => (
                    <button key={v.id} type="button" role="tab" aria-selected={view === v.id}
                        className={`ar-btn ar-btn-sm${view === v.id ? '' : ' ar-btn-ghost'}`}
                        onClick={() => setView(v.id)} data-testid={`plugins-view-${v.id}`}>
                        {v.label}{v.id === 'installed' ? ` (${installedCount})` : v.id === 'marketplaces' ? ` (${state.marketplaces.length})` : ''}
                    </button>
                ))}
            </div>
            {view === 'installed' && <InstalledView api={api} state={state} run={run} onBrowse={() => setView('browse')} onChecked={msg => addToast(msg, 'success')} />}
            {view === 'marketplaces' && <MarketplacesView api={api} marketplaces={state.marketplaces} run={run} />}
            {view === 'browse' && <BrowseView api={api} marketplaces={state.marketplaces} run={run} onAddMarketplace={() => setView('marketplaces')} />}
        </div>
    );
}

type Run = (action: () => Promise<unknown>, success?: string) => Promise<boolean>;

function InstalledView({ api, state, run, onBrowse, onChecked }: { api: PluginsApi; state: PluginsState; run: Run; onBrowse: () => void; onChecked: (msg: string) => void }) {
    const server = useAdminServer();
    const [checking, setChecking] = useState(false);
    const [globalOpen, setGlobalOpen] = useState(false);
    const [unreadableSkills, setUnreadableSkills] = useState<string[]>([]);
    const [skillsError, setSkillsError] = useState<string | null>(null);
    const global = state.plugins.find(p => p.id === GLOBAL_SKILLS_PLUGIN_ID);
    const installed = state.plugins.filter(p => p.id !== GLOBAL_SKILLS_PLUGIN_ID);

    useEffect(() => {
        if (!global || globalOpen) return;
        let active = true;
        setUnreadableSkills([]);
        setSkillsError(null);
        void listGlobalSkills(server.client).then(skills => {
            if (active) setUnreadableSkills(skills.filter(skill => skill.readError).map(skill => skill.name));
        }).catch(err => {
            if (active) setSkillsError(getSpaCocClientErrorMessage(err, 'Could not load skills'));
        });
        return () => { active = false; };
    }, [server.client, !!global, globalOpen]);

    return (
        <>
            {global && <SettingsCard title="Global" description="Skills available to every project and chat." data-testid="global-skills-plugin">
                <div className="ar-row">
                    <button type="button" className="ar-btn ar-btn-sm" aria-expanded={globalOpen}
                        onClick={() => setGlobalOpen(open => !open)}>{globalOpen ? 'Hide skills' : 'Manage skills'}</button>
                    <AdminToggle checked={isGloballyOn(state.enablement, global.id)} aria-label="Global skills on"
                        onChange={on => { void run(() => api.setEnabled(global.id, 'global', on ? null : false), `Global turned ${on ? 'on' : 'off'}`); }} />
                </div>
                {unreadableSkills.length > 0 && <div className="ar-row">
                    <a className="ar-teams-error" href={`#skills/installed/${encodeURIComponent(unreadableSkills[0])}`}
                        onClick={() => setGlobalOpen(false)}>
                        {unreadableSkills.length} skill{unreadableSkills.length === 1 ? '' : 's'} can&apos;t be read
                    </a>
                </div>}
                {skillsError && <p className="ar-teams-error" role="alert">{skillsError}</p>}
                {globalOpen && <SkillsView embedded />}
            </SettingsCard>}
            <SettingsCard title="Installed plugins"
                description="Each plugin is on for every chat unless you turn it off here, in a project, or in a chat. Plugins installed straight into Claude Code or Copilot CLI are not loaded in CoC."
                data-testid="plugins-installed-card">
                {installed.length === 0 && (
                    <div className="ar-row ar-hint" data-testid="plugins-installed-empty">
                        <span>No plugins yet. <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={onBrowse}>Browse plugins</button></span>
                    </div>
                )}
                {installed.map(p => (
                    <InstalledRow key={p.id} plugin={p} on={isGloballyOn(state.enablement, p.id)}
                        onToggle={on => run(() => api.setEnabled(p.id, 'global', on ? null : false), `${p.name} turned ${on ? 'on' : 'off'}`)}
                        onUpdate={() => run(() => api.update(p.id), `Updated ${p.name}`)}
                        onRemove={() => run(() => api.remove(p.id), `Removed ${p.name}`)} />
                ))}
            </SettingsCard>
            <SettingsCard title="Updates" description="CoC checks GitHub for newer plugin versions when you ask. Automatic updates never install a version that adds hooks, MCP servers, LSP servers or programs; those wait for you."
                data-testid="plugins-updates-card">
                <div className="ar-row">
                    <div className="ar-label-block"><div className="ar-name">Update plugins automatically</div></div>
                    <div className="ar-control">
                        <AdminToggle checked={state.settings.autoUpdate} aria-label="Update plugins automatically" data-testid="plugins-auto-update"
                            onChange={checked => { void run(() => api.setAutoUpdate(checked), checked ? 'Plugins will update automatically' : 'Plugins update only when you ask'); }} />
                    </div>
                </div>
                <div className="ar-row">
                    <div className="ar-label-block"><div className="ar-hint">Refresh marketplaces and look for new versions now.</div></div>
                    <div className="ar-control">
                        <button type="button" className="ar-btn ar-btn-sm" disabled={checking} data-testid="plugins-check-updates"
                            onClick={async () => {
                                setChecking(true);
                                let found = 0;
                                const ok = await run(async () => { found = (await api.checkUpdates()).results.length; });
                                if (ok) onChecked(found ? `${found} update${found === 1 ? '' : 's'} available` : 'All plugins are up to date');
                                setChecking(false);
                            }}>{checking ? 'Checking…' : 'Check for updates'}</button>
                    </div>
                </div>
            </SettingsCard>
        </>
    );
}

function InstalledRow({ plugin, on, onToggle, onUpdate, onRemove }: {
    plugin: InstalledPluginView;
    on: boolean;
    onToggle: (on: boolean) => void;
    onUpdate: () => void;
    onRemove: () => void;
}) {
    const [confirm, setConfirm] = useState(false);
    const components = componentSummary(plugin.components);
    const update = updateLabel(plugin);
    return (
        <div className="ar-row" data-testid={`plugin-row-${plugin.id}`}>
            <div className="ar-label-block min-w-0">
                <div className="ar-name">
                    {plugin.name} <span className="ar-muted">{versionLabel(plugin)} · {plugin.marketplace}</span>
                </div>
                {plugin.description && <div className="ar-hint">{plugin.description}</div>}
                <div className="ar-hint" data-testid="plugin-components">
                    {plugin.providers.map(p => p === 'claude' ? 'Claude' : p === 'codex' ? 'Codex' : 'Copilot').join(' and ') || 'No supported provider'}
                    {components ? ` · ${components}` : ''}
                    {runsCode(plugin.components) && <span className="ar-badge ar-badge-warning" style={{ marginLeft: 6 }} data-testid="plugin-runs-code">Runs code</span>}
                </div>
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                {update && (
                    <button type="button" className="ar-btn ar-btn-sm" onClick={onUpdate} data-testid="plugin-update"
                        title={plugin.update?.needsConfirm ? 'This version adds hooks, MCP servers, LSP servers or programs.' : undefined}>
                        {update}{plugin.update?.needsConfirm ? ' (runs new code)' : ''}
                    </button>
                )}
                {confirm
                    ? <>
                        <button type="button" className="ar-btn ar-btn-sm" onClick={() => { setConfirm(false); onRemove(); }} data-testid="plugin-remove-confirm">Remove</button>
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(false)}>Keep</button>
                    </>
                    : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(true)} aria-label={`Remove ${plugin.name}`} data-testid="plugin-remove">Remove</button>}
                <AdminToggle checked={on} onChange={onToggle} aria-label={`${plugin.name} on for all chats`} data-testid={`plugin-toggle-${plugin.id}`} />
            </div>
        </div>
    );
}

function MarketplacesView({ api, marketplaces, run }: { api: PluginsApi; marketplaces: MarketplaceView[]; run: Run }) {
    const [source, setSource] = useState('');
    const [adding, setAdding] = useState(false);
    return (
        <SettingsCard title="Marketplaces"
            description="GitHub repos with a plugin catalog (.claude-plugin/marketplace.json or similar). Private repos use the connected GitHub account picked for that repo in Providers > Accounts."
            data-testid="plugins-marketplaces-card">
            {marketplaces.length === 0 && <div className="ar-row ar-hint" data-testid="plugins-marketplaces-empty">No marketplaces yet.</div>}
            {marketplaces.map(m => <MarketplaceRow key={m.name} marketplace={m}
                onRefresh={() => run(() => api.refreshMarketplace(m.name), `Refreshed ${m.name}`)}
                onRemove={force => run(() => api.removeMarketplace(m.name, force), `Removed ${m.name}`)} />)}
            <SuggestedMarketplaceRows api={api} marketplaces={marketplaces} run={run} />
            <form className="ar-row" data-testid="plugins-add-marketplace"
                onSubmit={async e => {
                    e.preventDefault();
                    const value = source.trim();
                    if (!value) return;
                    setAdding(true);
                    if (await run(() => api.addMarketplace(value), `Added ${value}`)) setSource('');
                    setAdding(false);
                }}>
                <div className="ar-label-block" style={{ flex: 1 }}>
                    <input className="ar-input" style={{ width: '100%' }} value={source} onChange={e => setSource(e.target.value)}
                        placeholder="owner/repo or https://github.com/owner/repo" aria-label="Marketplace repo" data-testid="plugins-marketplace-input" />
                </div>
                <div className="ar-control">
                    <button type="submit" className="ar-btn ar-btn-sm" disabled={adding || !source.trim()} data-testid="plugins-marketplace-add">
                        {adding ? 'Adding…' : 'Add marketplace'}
                    </button>
                </div>
            </form>
        </SettingsCard>
    );
}

/** One-click adds for well-known public marketplaces not added yet. */
function SuggestedMarketplaceRows({ api, marketplaces, run }: { api: PluginsApi; marketplaces: MarketplaceView[]; run: Run }) {
    const [adding, setAdding] = useState<string | null>(null);
    const suggestions = suggestedMarketplaces(marketplaces);
    if (suggestions.length === 0) return null;
    return (
        <div data-testid="plugins-suggested-marketplaces">
            <div className="ar-row ar-hint">Suggested</div>
            {suggestions.map(s => (
                <div key={s.source} className="ar-row" data-testid={`suggested-marketplace-${s.source}`}>
                    <div className="ar-label-block min-w-0">
                        <div className="ar-name">{s.label} <span className="ar-muted">{s.source}</span></div>
                        <div className="ar-hint">{s.description}</div>
                    </div>
                    <div className="ar-control">
                        <button type="button" className="ar-btn ar-btn-sm" disabled={adding !== null} data-testid="suggested-marketplace-add"
                            onClick={async () => {
                                setAdding(s.source);
                                await run(() => api.addMarketplace(s.source), `Added ${s.source}`);
                                setAdding(null);
                            }}>{adding === s.source ? 'Adding…' : 'Add'}</button>
                    </div>
                </div>
            ))}
        </div>
    );
}

function MarketplaceRow({ marketplace, onRefresh, onRemove }: { marketplace: MarketplaceView; onRefresh: () => void; onRemove: (force: boolean) => void }) {
    const [confirm, setConfirm] = useState(false);
    const fetched = new Date(marketplace.fetchedAt ?? '');
    return (
        <div className="ar-row" data-testid={`marketplace-row-${marketplace.name}`}>
            <div className="ar-label-block min-w-0">
                <div className="ar-name">{marketplace.name} <span className="ar-muted">{marketplaceSourceLabel(marketplace)}</span></div>
                <div className="ar-hint">
                    {marketplace.plugins} plugin{marketplace.plugins === 1 ? '' : 's'}
                    {marketplace.fetchedWith ? ` · read with ${marketplace.fetchedWith}` : ''}
                    {Number.isNaN(fetched.getTime()) ? '' : ` · refreshed ${fetched.toLocaleString()}`}
                </div>
            </div>
            <div className="ar-control" style={{ gap: 6 }}>
                <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={onRefresh} data-testid="marketplace-refresh">Refresh</button>
                {confirm
                    ? <>
                        <button type="button" className="ar-btn ar-btn-sm" onClick={() => { setConfirm(false); onRemove(true); }} data-testid="marketplace-remove-confirm">
                            Remove with its plugins
                        </button>
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(false)}>Keep</button>
                    </>
                    : <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setConfirm(true)} aria-label={`Remove ${marketplace.name}`} data-testid="marketplace-remove">Remove</button>}
            </div>
        </div>
    );
}

function BrowseView({ api, marketplaces, run, onAddMarketplace }: { api: PluginsApi; marketplaces: MarketplaceView[]; run: Run; onAddMarketplace: () => void }) {
    const [entries, setEntries] = useState<CatalogEntryView[] | null>(null);
    const [query, setQuery] = useState('');
    const [pending, setPending] = useState<CatalogEntryView | null>(null);
    const [installing, setInstalling] = useState(false);

    const load = useCallback(async () => {
        try { setEntries((await api.catalog()).plugins); } catch { setEntries([]); }
    }, [api]);
    useEffect(() => { void load(); }, [load]);

    const shown = useMemo(() => filterCatalog(entries ?? [], query), [entries, query]);

    if (marketplaces.length === 0) {
        return (
            <SettingsCard title="Browse plugins" data-testid="plugins-browse-card"
                description="Add a marketplace first; its plugins show up here.">
                <SuggestedMarketplaceRows api={api} marketplaces={marketplaces} run={async (action, success) => {
                    const ok = await run(action, success);
                    if (ok) await load();
                    return ok;
                }} />
                <div className="ar-row">
                    <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={onAddMarketplace} data-testid="plugins-browse-add-marketplace">Add another marketplace</button>
                </div>
            </SettingsCard>
        );
    }

    return (
        <SettingsCard title="Browse plugins" description="Plugins from every marketplace you added." data-testid="plugins-browse-card">
            <div className="ar-row">
                <input className="ar-input" style={{ width: '100%' }} value={query} onChange={e => setQuery(e.target.value)}
                    placeholder="Search plugins" aria-label="Search plugins" data-testid="plugins-search" />
            </div>
            {entries === null && <div className="ar-row ar-hint">Loading…</div>}
            {entries !== null && shown.length === 0 && <div className="ar-row ar-hint" data-testid="plugins-browse-empty">No plugins match.</div>}
            {shown.map(e => (
                <Fragment key={e.id}>
                <div className="ar-row" data-testid={`catalog-row-${e.id}`}>
                    <div className="ar-label-block min-w-0">
                        <div className="ar-name">{e.name} <span className="ar-muted">{e.version ? `v${e.version} · ` : ''}{e.marketplace}</span></div>
                        {e.description && <div className="ar-hint">{e.description}</div>}
                    </div>
                    <div className="ar-control" style={{ gap: 6 }}>
                        {e.installed
                            ? <span className="ar-badge" data-testid="catalog-installed">Installed</span>
                            : !e.supported
                                ? <span className="ar-badge" title="Only GitHub and in-repo plugin sources are supported for now." data-testid="catalog-unsupported">Unsupported source</span>
                                : pending?.id === e.id ? null
                                : <button type="button" className="ar-btn ar-btn-sm" disabled={pending !== null} onClick={() => setPending(e)} data-testid="catalog-install">Install</button>}
                    </div>
                </div>
                {/* The confirm opens right under the row that asked for it. */}
                {pending?.id === e.id && (
                <div className="ar-row" role="alertdialog" aria-label={`Install ${pending.name}`} data-testid="plugins-install-confirm">
                    <div className="ar-label-block">
                        <div className="ar-hint">{TRUST_WARNING} It turns on for every Claude and Copilot chat; you can turn it off afterwards.</div>
                    </div>
                    <div className="ar-control" style={{ gap: 6 }}>
                        <button type="button" className="ar-btn ar-btn-sm" disabled={installing} data-testid="plugins-install-confirm-button"
                            onClick={async () => {
                                setInstalling(true);
                                const target = pending;
                                if (await run(() => api.install(target.id), `Installed ${target.name}`)) { setPending(null); await load(); }
                                setInstalling(false);
                            }}>{installing ? 'Installing…' : 'Install'}</button>
                        <button type="button" className="ar-btn ar-btn-ghost ar-btn-sm" onClick={() => setPending(null)} data-testid="plugins-install-cancel">Cancel</button>
                    </div>
                </div>
                )}
                </Fragment>
            ))}
        </SettingsCard>
    );
}
