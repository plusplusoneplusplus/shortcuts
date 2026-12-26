/**
 * Project settings > General > Plugins: per-project on/off for each CoC plugin. "Default" follows the plugin's global
 * switch (Settings > Plugins). Renders nothing while plugins are off there (the server answers 404); with none
 * installed it points to Settings > Plugins so the feature can be found.
 */

import { useEffect, useMemo, useState } from 'react';
import { cn } from '../../ui';
import { getCocClientFor, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { pluginsApi, type PluginsState } from '../../admin/plugins/pluginsApi';
import { isGloballyOn, isPluginsState } from '../../admin/plugins/pluginsModel';
import { tr } from '../../../i18n';

const FIELD = 'rounded-lg border border-[#d4d4d4] bg-[#fafafa] text-[13px] dark:border-line-dark dark:bg-page-dark';
const MUTED = 'text-[12px] text-ink-soft dark:text-ink-dark-soft';

type Choice = 'default' | 'on' | 'off';

export function ProjectPluginRows({ projectId, baseUrl }: { projectId: string; baseUrl?: string }) {
    const api = useMemo(() => pluginsApi(getCocClientFor(baseUrl)), [baseUrl]);
    const [state, setState] = useState<PluginsState | null>(null);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        let live = true;
        api.list({ projectId }).then(next => { if (live) setState(isPluginsState(next) ? next : null); }).catch(() => { if (live) setState(null); });
        return () => { live = false; };
    }, [api, projectId]);

    if (!state) return null;
    if (state.plugins.length === 0) {
        return (
            <div data-testid="project-settings-plugins">
                <div className="my-3 border-t border-[#ececec] dark:border-[#333]" />
                <div className="text-[13px] font-medium">{tr('projects.plugins')}</div>
                <div className={cn('mt-0.5', MUTED)} data-testid="project-settings-plugins-empty">
                    {tr('projects.noPluginsInstalledYet')}{' '}
                    {baseUrl
                        ? tr('projects.installThemInSettingsPluginsOn')
                        : <a href="#admin/plugins" className="underline" data-testid="project-settings-plugins-manage">{tr('projects.installPluginsInSettings')}</a>}
                </div>
            </div>
        );
    }
    const overrides = state.enablement.projects[projectId] ?? {};
    return (
        <div data-testid="project-settings-plugins">
            <div className="my-3 border-t border-[#ececec] dark:border-[#333]" />
            <div className="text-[13px] font-medium">{tr('projects.plugins')}</div>
            <div className={cn('mt-0.5', MUTED)}>{tr('projects.claudeAndCopilotChatsInThis')}</div>
            {state.plugins.map(p => {
                const override = overrides[p.id];
                const value: Choice = override === undefined ? 'default' : override ? 'on' : 'off';
                return (
                    <div key={p.id} className="flex items-center justify-between gap-4 py-2" data-testid={`project-settings-plugin-${p.id}`}>
                        <div className="min-w-0">
                            <div className="text-[13px] font-medium">{p.name}</div>
                            {p.description && <div className={cn('mt-0.5 truncate', MUTED)}>{p.description}</div>}
                        </div>
                        <select value={value} aria-label={tr('projects.nameInThisProject', { name: p.name })} className={cn('px-2 py-1', FIELD)}
                            data-testid={`project-settings-plugin-select-${p.id}`}
                            onChange={async e => {
                                const next = e.target.value as Choice;
                                setError(null);
                                try {
                                    await api.setEnabled(p.id, 'project', next === 'default' ? null : next === 'on', projectId);
                                    const fresh = await api.list({ projectId });
                                    setState(isPluginsState(fresh) ? fresh : null);
                                } catch (err) {
                                    setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotSave')));
                                }
                            }}>
                            <option value="default">{isGloballyOn(state.enablement, p.id) ? tr('projects.defaultOn') : tr('projects.defaultOff')}</option>
                            <option value="on">{tr('common.on')}</option>
                            <option value="off">{tr('common.off')}</option>
                        </select>
                    </div>
                );
            })}
            {error && <div role="alert" className="text-[11.5px] text-[#dc2626]">{error}</div>}
        </div>
    );
}
