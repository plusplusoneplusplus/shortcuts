/**
 * Composer "Plugins" chip: the CoC plugins a Claude or Copilot chat loads,
 * with an on/off/default choice for this chat only (chat beats project beats
 * global). Hidden for other providers, before the chat exists, and while the
 * owning server has plugins off (404) or none installed for the provider.
 * Changes apply from the chat's next turn.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useCocClient } from '../../repos/cloneRouting';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { pluginsApi, type PluginsState } from '../../admin/plugins/pluginsApi';
import { isOnForChat, isPluginsState } from '../../admin/plugins/pluginsModel';
import { cn } from '../../ui';
import { getWorkspaceIdFromSelectionId } from '../../repos/cloneIdentity';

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
    useEffect(() => {
        if (!open) return;
        const onDown = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
    }, [open]);

    if (!supported || !processId || !state) return null;
    const plugins = state.plugins.filter(p => p.providers.includes(provider));
    if (plugins.length === 0) return null;
    const context = { projectId: hostWorkspaceId, chatId: processId };
    const onCount = plugins.filter(p => isOnForChat(state.enablement, p.id, context)).length;
    const chatOverrides = state.enablement.chats?.[processId] ?? {};

    return (
        <div ref={ref} className="relative shrink-0" data-testid="chat-plugins">
            <button type="button" onClick={() => setOpen(o => !o)} aria-haspopup="menu" aria-expanded={open}
                aria-label={`Plugins: ${onCount} of ${plugins.length} on`} title={`Plugins: ${onCount} of ${plugins.length} on for this chat`}
                className="ctool inline-flex items-center gap-1 h-[22px] px-1.5 rounded-sm text-[11px] text-[#5a5a5a] dark:text-[#999999] hover:bg-[#f3f3f3] dark:hover:bg-[#2a2d2e] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#5b4bdb]/50"
                data-testid="chat-plugins-btn">
                <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
                    <path d="M6 2.5h4v3h3v4h-3v4H6v-4H3v-4h3z" strokeLinejoin="round" />
                </svg>
                <span>{onCount}</span>
            </button>
            {open && (
                <div role="menu" aria-label="Plugins for this chat" data-testid="chat-plugins-menu"
                    className="absolute bottom-full mb-1 right-0 z-[10000] w-[260px] py-1 rounded-md shadow-lg bg-white dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c]">
                    <div className="px-2.5 py-1 text-[11px] text-[#616161] dark:text-[#a0a0a0]">Plugins for this chat (from the next message)</div>
                    {plugins.map(p => {
                        const override = chatOverrides[p.id];
                        const value: Choice = override === undefined ? 'default' : override ? 'on' : 'off';
                        const inherited = isOnForChat(state.enablement, p.id, { projectId: hostWorkspaceId });
                        return (
                            <div key={p.id} className="flex items-center justify-between gap-2 px-2.5 py-1" data-testid={`chat-plugin-${p.id}`}>
                                <span className={cn('min-w-0 truncate text-[12px]', !isOnForChat(state.enablement, p.id, context) && 'text-[#9a9a9a]')}>{p.name}</span>
                                <select value={value} aria-label={`${p.name} in this chat`} data-testid={`chat-plugin-select-${p.id}`}
                                    className="rounded border border-[#d4d4d4] bg-[#fafafa] px-1 text-[11px] dark:border-[#3c3c3c] dark:bg-[#1e1e1e]"
                                    onChange={async e => {
                                        const next = e.target.value as Choice;
                                        setError(null);
                                        try {
                                            await api.setEnabled(p.id, 'chat', next === 'default' ? null : next === 'on', processId, hostWorkspaceId);
                                            await load();
                                        } catch (err) {
                                            setError(getSpaCocClientErrorMessage(err, 'Could not save.'));
                                        }
                                    }}>
                                    <option value="default">Default ({inherited ? 'on' : 'off'})</option>
                                    <option value="on">On</option>
                                    <option value="off">Off</option>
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
