/**
 * Plugins & Skills: browse marketplaces, install and manage Claude Code and Copilot plugins, and the Global skills.
 *
 * GitHub fetches use the connected account picked for each repo, so private marketplaces work once an account with
 * access is connected.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useAdminServer } from '../adminTarget';
import { RowMenuButton } from '../../features/projects-shell/RowMenu';
import { SkillsView } from '../../features/skills/SkillsView';
import { listGlobalSkills } from '../../features/skills/skillExtensions';
import { Button, cn, Dialog } from '../../ui';
import { isPluginsOff, pluginsApi, type CatalogEntryView, type InstalledPluginView, type PluginsApi, type PluginsState } from './pluginsApi';
import { isGloballyOn, pluginTitle } from './pluginsModel';
import { MarketplacesDialog } from './MarketplacesDialog';
import { PluginBrowse } from './PluginBrowse';
import { PluginDetailsDialog } from './PluginDetailsDialog';
import { PluginInstalled } from './PluginInstalled';
import { ErrorNote, FIELD, LINE, MUTED, Switch, type Run } from './PluginParts';
import { tr } from '../../../i18n';
import { Tr } from '../../../i18n/Tr';

type View = 'browse' | 'installed' | 'skills';
type OpenDialog = { kind: 'details'; id: string } | { kind: 'marketplaces' } | { kind: 'install' };

interface PluginsPanelProps {
    addToast: (msg: string, kind: 'success' | 'error') => void;
}

const GLOBAL_SKILLS_PLUGIN_ID = 'global@coc';

export function PluginsPanel({ addToast }: PluginsPanelProps) {
    const server = useAdminServer();
    const api = useMemo(() => pluginsApi(server.client), [server.client]);
    const [state, setState] = useState<PluginsState | null>(null);
    const [catalog, setCatalog] = useState<CatalogEntryView[] | null>(null);
    const [catalogError, setCatalogError] = useState<string | null>(null);
    const [disabled, setDisabled] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [view, setView] = useState<View>('browse');
    const [dialog, setDialog] = useState<OpenDialog | null>(null);
    const [removing, setRemoving] = useState<InstalledPluginView | null>(null);

    const refresh = useCallback(async () => {
        try {
            setState(await api.list());
            setDisabled(false);
            setLoadError(null);
        } catch (err) {
            if (isPluginsOff(err)) setDisabled(true);
            else setLoadError(getSpaCocClientErrorMessage(err, tr('admin.couldNotLoadPlugins')));
        }
    }, [api]);
    const refreshCatalog = useCallback(async () => {
        try {
            setCatalog((await api.catalog()).plugins.filter(p => p.id !== GLOBAL_SKILLS_PLUGIN_ID));
            setCatalogError(null);
        } catch (err) {
            setCatalogError(getSpaCocClientErrorMessage(err, tr('admin.couldNotLoadTheMarketplaces')));
        }
    }, [api]);
    useEffect(() => { void refresh(); }, [refresh]);
    // The catalog follows the marketplaces: read again when one is added, removed or refreshed.
    const catalogKey = state?.marketplaces.map(m => `${m.name} ${m.fetchedAt ?? ''} ${m.plugins}`).join('\n');
    useEffect(() => { if (catalogKey !== undefined) void refreshCatalog(); }, [catalogKey, refreshCatalog]);

    const run: Run = useCallback(async (action, success) => {
        try {
            await action();
            if (success) addToast(success, 'success');
            return true;
        } catch (err) {
            addToast(getSpaCocClientErrorMessage(err, tr('admin.somethingWentWrong')), 'error');
            return false;
        } finally {
            // Also after a failure: "Update all" may have changed some plugins before it.
            await refresh();
        }
    }, [refresh, addToast]);

    const closeDialog = useCallback(() => setDialog(null), []);

    if (disabled) {
        return <p className={cn('text-sm', MUTED)} data-testid="plugins-disabled">{tr('admin.pluginsAreOffOnThisServer')}</p>;
    }
    if (!state) {
        return loadError
            ? <div data-testid="plugins-load-error"><ErrorNote message={loadError} onRetry={() => { void refresh(); }} /></div>
            : <p className={cn('text-sm', MUTED)} data-testid="plugins-loading">{tr('admin.loadingPlugins')}</p>;
    }

    const global = state.plugins.find(p => p.id === GLOBAL_SKILLS_PLUGIN_ID);
    const installed = state.plugins.filter(p => p.id !== GLOBAL_SKILLS_PLUGIN_ID);
    const updates = installed.filter(p => p.update).length;
    const views: Array<{ id: View; label: string }> = [
        { id: 'browse', label: tr('admin.browse') },
        { id: 'installed', label: tr('admin.installedCount', { count: installed.length }) },
        ...(global ? [{ id: 'skills' as const, label: tr('admin.globalSkills') }] : []),
    ];
    const open = (id: string) => setDialog({ kind: 'details', id });

    return (
        <div className="mx-auto max-w-[1100px] text-[#1e1e1e] dark:text-[#cccccc]" data-testid="plugins-panel">
            <div className={cn('mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-b', LINE)}>
                <div role="tablist" aria-label={tr('admin.pluginsViews')} className="flex flex-1 gap-4">
                    {views.map(v => (
                        <button key={v.id} type="button" role="tab" aria-selected={view === v.id} onClick={() => setView(v.id)} data-testid={`plugins-view-${v.id}`}
                            className={cn('-mb-px whitespace-nowrap border-b-2 px-0.5 py-2 text-sm', view === v.id ? 'border-[#5b4bdb] font-semibold dark:border-[#8577f5]' : cn('border-transparent', MUTED))}>
                            {v.label}
                            {v.id === 'installed' && updates > 0 && <span className="ml-1.5 rounded-full bg-[#5b4bdb] px-1.5 text-[11px] font-semibold text-white" title={tr('admin.countUpdatesAvailable', { count: updates })} data-testid="plugins-updates-badge">{updates}</span>}
                        </button>
                    ))}
                </div>
                <RowMenuButton name={tr('admin.plugins')} buttonTestId="plugins-add" menuTestId="plugins-add-menu" itemTestIdPrefix="plugins-add-"
                    trigger={{ label: tr('common.add'), className: 'mb-1.5 rounded-md border border-[#d0d0d0] px-3 py-1.5 text-[13px] hover:bg-black/[0.04] dark:border-[#3c3c3c] dark:hover:bg-white/[0.04]', content: tr('admin.add') }}
                    items={[{ id: 'install', label: tr('admin.pluginFromARepo') }, { id: 'marketplaces', label: tr('admin.manageMarketplaces'), separatorBefore: true }]}
                    onSelect={id => setDialog({ kind: id === 'install' ? 'install' : 'marketplaces' })} />
            </div>
            {loadError && <div className="mb-3"><ErrorNote message={loadError} onRetry={() => { void refresh(); }} /></div>}
            {view === 'browse' && <PluginBrowse api={api} run={run} marketplaces={state.marketplaces} entries={catalog} error={catalogError}
                onRetry={() => { void refreshCatalog(); }} onOpen={open} onManage={() => setDialog({ kind: 'marketplaces' })} />}
            {view === 'installed' && <PluginInstalled api={api} state={state} plugins={installed} run={run} onOpen={open} onRemove={setRemoving}
                onBrowse={() => setView('browse')} onToast={msg => addToast(msg, 'success')} />}
            {view === 'skills' && global && <GlobalSkills api={api} on={isGloballyOn(state.enablement, global.id)} run={run} />}

            {dialog?.kind === 'details' && <PluginDetailsDialog api={api} entry={catalog?.find(e => e.id === dialog.id)} installed={installed.find(p => p.id === dialog.id)}
                on={isGloballyOn(state.enablement, dialog.id)} run={run} onChanged={() => { void refreshCatalog(); }} onRemove={setRemoving} onClose={closeDialog} />}
            {dialog?.kind === 'marketplaces' && <MarketplacesDialog api={api} state={state} run={run} onClose={closeDialog} />}
            {dialog?.kind === 'install' && <InstallSourceDialog api={api} run={run} onClose={closeDialog} onInstalled={() => { setView('installed'); closeDialog(); }} />}
            {removing && (
                <Dialog open onClose={() => setRemoving(null)} title={tr('admin.removeRemoving', { removing: pluginTitle(removing) })} trapFocus footer={<>
                    <Button variant="secondary" onClick={() => setRemoving(null)}>{tr('common.cancel')}</Button>
                    <Button variant="danger" data-testid="plugin-remove-confirm" onClick={async () => {
                        const target = removing;
                        setRemoving(null);
                        if (await run(() => api.remove(target.id), tr('admin.removedName', { name: pluginTitle(target) }))) { closeDialog(); void refreshCatalog(); }
                    }}>{tr('common.remove')}</Button>
                </>}>
                    {tr('admin.chatsStopUsingItAndIts')}
                </Dialog>
            )}
        </div>
    );
}

/** Installs a plugin that no marketplace lists: a GitHub repo, a folder in one, or a folder on the server. */
function InstallSourceDialog({ api, run, onInstalled, onClose }: { api: PluginsApi; run: Run; onInstalled: () => void; onClose: () => void }) {
    const [source, setSource] = useState('');
    const [busy, setBusy] = useState(false);
    return (
        <Dialog open onClose={onClose} title={tr('admin.installAPlugin')} trapFocus>
            <form className="flex flex-col gap-3" data-testid="plugins-install-source" onSubmit={async e => {
                e.preventDefault();
                const value = source.trim();
                if (!value || busy) return;
                setBusy(true);
                const ok = await run(() => api.install(value), tr('admin.installedName', { name: value }));
                setBusy(false);
                if (ok) onInstalled();
            }}>
                <input data-dialog-initial-focus className={cn(FIELD, 'w-full')} value={source} onChange={e => setSource(e.target.value)}
                    placeholder="owner/repo" aria-label={tr('admin.pluginSource')} data-testid="plugins-install-source-input" />
                <p className={cn('m-0 text-[13px]', MUTED)}><Tr k="admin.aGitHubRepoOrUrlOwner" tags={{ code: <code /> }} /></p>
                <p className="m-0 rounded-md bg-[#fff4dc] px-3 py-2 text-[13px] text-[#6b4a00] dark:bg-[#3a2f14] dark:text-[#f0d590]">
                    {tr('admin.pluginsCanRunCodeOnThis')}
                </p>
                <div className="flex justify-end gap-2">
                    <Button variant="secondary" disabled={busy} onClick={onClose}>{tr('common.cancel')}</Button>
                    <Button type="submit" loading={busy} disabled={!source.trim()} data-testid="plugins-install-source-button">{tr('admin.install')}</Button>
                </div>
            </form>
        </Dialog>
    );
}

/** The built-in Global plugin: the skills every project and chat gets. */
function GlobalSkills({ api, on, run }: { api: PluginsApi; on: boolean; run: Run }) {
    const server = useAdminServer();
    const [unreadable, setUnreadable] = useState<string[]>([]);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        let active = true;
        setUnreadable([]);
        setError(null);
        listGlobalSkills(server.client).then(
            skills => { if (active) setUnreadable(skills.filter(s => s.readError).map(s => s.name)); },
            err => { if (active) setError(getSpaCocClientErrorMessage(err, tr('admin.couldNotLoadSkills'))); },
        );
        return () => { active = false; };
    }, [server.client]);
    return (
        <div data-testid="global-skills-plugin">
            <div className="mb-3 flex items-center gap-3">
                <span className={cn('flex-1 text-[13px]', MUTED)}>{tr('admin.skillsEveryProjectAndChatCan')}</span>
                <Switch checked={on} label={tr('admin.globalSkillsOn')} onChange={next => { void run(() => api.setEnabled(GLOBAL_SKILLS_PLUGIN_ID, 'global', next ? null : false), next ? tr('admin.globalSkillsTurnedOn') : tr('admin.globalSkillsTurnedOff')); }} />
            </div>
            {unreadable.length > 0 && (
                <p className="m-0 mb-3 text-[13px]">
                    <a className="text-[#b42318] underline dark:text-[#f08080]" href={`#skills/installed/${encodeURIComponent(unreadable[0])}`}>
                        {tr('admin.countSkillsCantBeRead', { count: unreadable.length })}
                    </a>
                </p>
            )}
            {error && <ErrorNote message={error} />}
            <div className={cn('overflow-hidden rounded-lg border', LINE)}><SkillsView embedded /></div>
        </div>
    );
}
