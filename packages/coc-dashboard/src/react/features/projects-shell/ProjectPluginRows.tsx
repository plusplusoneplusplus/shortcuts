/**
 * Project settings > General > Plugins: per-project on/off for each CoC
 * plugin. "Default" follows the plugin's global switch (Settings > Plugins).
 * Read from and saved on the server that owns the project. Renders nothing
 * while plugins are off there (the server answers 404); with none installed
 * it points to Settings > Plugins so the feature can be found.
 */

import { useEffect, useMemo, useState } from 'react';
import { cn } from '../../ui';
import { getCocClientFor, getSpaCocClientErrorMessage } from '../../api/cocClient';
import { pluginsApi, type PluginsState } from '../../admin/plugins/pluginsApi';
import { isGloballyOn, isPluginsState } from '../../admin/plugins/pluginsModel';

const FIELD = 'rounded-lg border border-[#d4d4d4] bg-[#fafafa] text-[13px] dark:border-[#3c3c3c] dark:bg-[#1e1e1e]';
const MUTED = 'text-[12px] text-[#616161] dark:text-[#a0a0a0]';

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
                <div className="text-[13px] font-medium">Plugins</div>
                <div className={cn('mt-0.5', MUTED)} data-testid="project-settings-plugins-empty">
                    No plugins installed yet.{' '}
                    {baseUrl
                        ? 'Install them in Settings > Plugins on the server that owns this project.'
                        : <a href="#admin/plugins" className="underline" data-testid="project-settings-plugins-manage">Install plugins in Settings</a>}
                </div>
            </div>
        );
    }
    const overrides = state.enablement.projects[projectId] ?? {};
    return (
        <div data-testid="project-settings-plugins">
            <div className="my-3 border-t border-[#ececec] dark:border-[#333]" />
            <div className="text-[13px] font-medium">Plugins</div>
            <div className={cn('mt-0.5', MUTED)}>Claude and Copilot chats in this project load the plugins that are on.</div>
            {state.plugins.map(p => {
                const override = overrides[p.id];
                const value: Choice = override === undefined ? 'default' : override ? 'on' : 'off';
                return (
                    <div key={p.id} className="flex items-center justify-between gap-4 py-2" data-testid={`project-settings-plugin-${p.id}`}>
                        <div className="min-w-0">
                            <div className="text-[13px] font-medium">{p.name}</div>
                            {p.description && <div className={cn('mt-0.5 truncate', MUTED)}>{p.description}</div>}
                        </div>
                        <select value={value} aria-label={`${p.name} in this project`} className={cn('px-2 py-1', FIELD)}
                            data-testid={`project-settings-plugin-select-${p.id}`}
                            onChange={async e => {
                                const next = e.target.value as Choice;
                                setError(null);
                                try {
                                    await api.setEnabled(p.id, 'project', next === 'default' ? null : next === 'on', projectId);
                                    const fresh = await api.list({ projectId });
                                    setState(isPluginsState(fresh) ? fresh : null);
                                } catch (err) {
                                    setError(getSpaCocClientErrorMessage(err, 'Could not save.'));
                                }
                            }}>
                            <option value="default">Default ({isGloballyOn(state.enablement, p.id) ? 'on' : 'off'})</option>
                            <option value="on">On</option>
                            <option value="off">Off</option>
                        </select>
                    </div>
                );
            })}
            {error && <div role="alert" className="text-[11.5px] text-[#dc2626]">{error}</div>}
        </div>
    );
}
