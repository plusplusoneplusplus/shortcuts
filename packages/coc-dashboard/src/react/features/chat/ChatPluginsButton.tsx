/**
 * Composer "Plugins" chip: the CoC plugins a Claude or Copilot chat loads, with an on/off/default choice for this
 * chat only (chat beats project beats global). Hidden for other providers, before the chat exists, and while the
 * owning server has plugins off (404) or none installed for the provider.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCocClient } from '../../repos/cloneRouting';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { pluginsApi, type PluginsState } from '../../admin/plugins/pluginsApi';
import { isOnForChat, isPluginsState } from '../../admin/plugins/pluginsModel';
import { cn } from '../../ui';
import { getWorkspaceIdFromSelectionId } from '../../repos/cloneIdentity';
import { useDismiss } from '../../hooks/ui/useDismiss';
import { tr } from '../../../i18n';

type Choice = 'default' | 'on' | 'off';

export function ChatPluginsButton({ workspaceId, processId, provider }: { workspaceId?: string; processId?: string | null; provider: string }) {
    const client = useCocClient(workspaceId);
    const hostWorkspaceId = workspaceId ? getWorkspaceIdFromSelectionId(workspaceId) : undefined;
    const api = useMemo(() => pluginsApi(client), [client]);
    const [state, setState] = useState<PluginsState | null>(null);
    const [open, setOpen] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const ref = useRef<HTMLDivElement>(null);
    const supported = provider === 'claude' || provider === 'copilot' || provider === 'codex';

    const load = useCallback(async () => {
        try {
            const next = await api.list({ projectId: hostWorkspaceId, chatId: processId ?? undefined });
            setState(isPluginsState(next) ? next : null);
        } catch { setState(null); }
    }, [api, hostWorkspaceId, processId]);
    useEffect(() => { if (supported && processId) void load(); }, [supported, processId, load]);
    useDismiss(open, [ref], () => setOpen(false));

    if (!supported || !processId || !state) return null;
    const plugins = state.plugins.filter(p => p.providers.includes(provider));
    if (plugins.length === 0) return null;
    const context = { projectId: hostWorkspaceId, chatId: processId };
    const onCount = plugins.filter(p => isOnForChat(state.enablement, p.id, context)).length;
    const chatOverrides = state.enablement.chats?.[processId] ?? {};

    return (
        <div ref={ref} className="relative shrink-0" data-testid="chat-plugins">
            <button type="button" onClick={() => setOpen(o => !o)} aria-haspopup="menu" aria-expanded={open}
                aria-label={tr('chat.pluginsOnCountOfCountOn', { onCount, count: plugins.length })} title={tr('chat.pluginsOnCountOfCountOnFor', { onCount, count: plugins.length })}
                className="ctool inline-flex items-center gap-1 h-[22px] px-1.5 rounded-sm text-[11px] text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb]/50"
                data-testid="chat-plugins-btn">
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
                    <path d="M6 2.5h4v3h3v4h-3v4H6v-4H3v-4h3z" strokeLinejoin="round" />
                </svg>
                <span>{onCount}</span>
            </button>
            {open && (
                <div role="menu" aria-label={tr('chat.pluginsForThisChat')} data-testid="chat-plugins-menu"
                    className="absolute bottom-full mb-1 right-0 z-[10000] w-[260px] py-1 rounded-md shadow-lg bg-white dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]">
                    <div className="px-2.5 py-1 text-[11px] text-[#616161] dark:text-[#a0a0a0]">{tr('chat.pluginsForThisChatFromThe')}</div>
                    {plugins.map(p => {
                        const override = chatOverrides[p.id];
                        const value: Choice = override === undefined ? 'default' : override ? 'on' : 'off';
                        const inherited = isOnForChat(state.enablement, p.id, { projectId: hostWorkspaceId });
                        return (
                            <div key={p.id} className="flex items-center justify-between gap-2 px-2.5 py-1" data-testid={`chat-plugin-${p.id}`}>
                                <span className={cn('min-w-0 truncate text-[12px]', !isOnForChat(state.enablement, p.id, context) && 'text-[#9a9a9a]')}>{p.name}</span>
                                <select value={value} aria-label={tr('chat.nameInThisChat', { name: p.name })} data-testid={`chat-plugin-select-${p.id}`}
                                    className="rounded border border-[#d4d4d4] bg-[#fafafa] px-1 text-[11px] dark:border-[#3c3c3c] dark:bg-[#1e1e1e]"
                                    onChange={async e => {
                                        const next = e.target.value as Choice;
                                        setError(null);
                                        try {
                                            await api.setEnabled(p.id, 'chat', next === 'default' ? null : next === 'on', processId, hostWorkspaceId);
                                            await load();
                                        } catch (err) {
                                            setError(getSpaCocClientErrorMessage(err, tr('chat.couldNotSave')));
                                        }
                                    }}>
                                    <option value="default">{inherited ? tr('chat.defaultOn') : tr('chat.defaultOff')}</option>
                                    <option value="on">{tr('common.on')}</option>
                                    <option value="off">{tr('common.off')}</option>
                                </select>
                            </div>
                        );
                    })}
                    {error && <div role="alert" className="px-2.5 py-1 text-[11px] text-[#dc2626]">{error}</div>}
                </div>
            )}
        </div>
    );
}
