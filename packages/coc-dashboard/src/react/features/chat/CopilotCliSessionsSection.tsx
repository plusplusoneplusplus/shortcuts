/**
 * Copilot CLI sessions in a repo's chat list: sessions started with the Copilot CLI in this repo's folder (or, with
 * "All folders", anywhere on the server's machine). Clicking one imports it into the repo as a normal chat
 * (ChatService.ImportCopilotCliSession) and opens it; the row then leaves this section because the server hides
 * imported sessions.
 */
import { useCallback, useEffect, useState } from 'react';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import type { CopilotCliSession } from '@plusplusoneplusplus/coc-api';
import { chatRpc } from '../../api/chatRpc';
import type { CocClient } from '../../api/coc-client';
import { formatRelativeTime } from '../../utils/format';
import { cn } from '../../ui';
import { tr } from '../../../i18n';

export const COPILOT_CLI_SECTION_PAGE_SIZE = 50;

export interface CopilotCliSessionsSectionProps {
    client: Pick<CocClient, 'options'>;
    repoId: string;
    /** Called with the imported (or already imported) chat's id. */
    onOpenChat: (chatId: string) => void;
    /** Re-read the chat list so the imported chat shows up. */
    onImported?: () => void;
}

export function CopilotCliSessionsSection({ client, repoId, onOpenChat, onImported }: CopilotCliSessionsSectionProps) {
    const [sessions, setSessions] = useState<CopilotCliSession[]>([]);
    const [total, setTotal] = useState(0);
    const [allFolders, setAllFolders] = useState(false);
    const [expanded, setExpanded] = useState(true);
    const [importingId, setImportingId] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [reloadKey, setReloadKey] = useState(0);

    useEffect(() => {
        const onFocus = () => setReloadKey(k => k + 1);
        window.addEventListener('focus', onFocus);
        return () => window.removeEventListener('focus', onFocus);
    }, []);

    useEffect(() => {
        let cancelled = false;
        Promise.resolve()
            .then(() => chatRpc(client).listCopilotCliSessions({ repoId, repoFolderOnly: !allFolders, pageSize: COPILOT_CLI_SECTION_PAGE_SIZE }))
            .then(res => {
                if (cancelled) {return;}
                setSessions(res.sessions);
                setTotal(res.total);
            })
            // A server without the RPC, or no Copilot CLI: show nothing.
            .catch(() => { if (!cancelled) { setSessions([]); setTotal(0); } });
        return () => { cancelled = true; };
    }, [client, repoId, allFolders, reloadKey]);

    const open = useCallback(async (session: CopilotCliSession) => {
        if (importingId) {return;}
        setImportingId(session.sessionId);
        setError(null);
        try {
            const { chatId } = await chatRpc(client).importCopilotCliSession({ repoId, sessionId: session.sessionId });
            setSessions(list => list.filter(s => s.sessionId !== session.sessionId));
            setTotal(t => Math.max(0, t - 1));
            onImported?.();
            onOpenChat(chatId);
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setImportingId(null);
        }
    }, [client, repoId, importingId, onImported, onOpenChat]);

    if (total === 0 && !allFolders) {return null;}

    return (
        <div data-section="copilot-cli" data-testid="copilot-cli-section" className="-mx-2 md:-mx-4">
            <div className="sticky top-0 z-[2] flex items-center gap-1.5 px-3 py-1 border-b backdrop-blur-md backdrop-saturate-150 bg-white/[0.94] dark:bg-page-dark/[0.94] border-line/80 dark:border-line-dark/80">
                <button
                    type="button"
                    className="flex items-center gap-1.5 text-[10px] leading-none font-mono font-semibold uppercase tracking-[0.1em] text-ink-faint dark:text-ink-dark-soft hover:text-accent dark:hover:text-accent-dark transition-colors"
                    onClick={() => setExpanded(v => !v)}
                    aria-expanded={expanded}
                    data-testid="copilot-cli-section-toggle"
                >
                    <span className="text-[10px]">{expanded ? '▼' : '▶'}</span>
                    {tr('chat.copilotCli')}
                </button>
                <button
                    type="button"
                    className="ml-auto text-[10px] text-accent dark:text-accent-dark hover:underline"
                    onClick={() => setAllFolders(v => !v)}
                    title={allFolders ? tr('chat.showOnlySessionsStartedInThis') : tr('chat.showCopilotCliSessionsFromEvery')}
                    data-testid="copilot-cli-folder-toggle"
                >
                    {allFolders ? tr('chat.thisRepo') : tr('chat.allFolders')}
                </button>
                <span className="text-[10px] leading-none font-mono tabular-nums text-ink-faint dark:text-ink-dark-soft">{total}</span>
            </div>
            {expanded && (
                <div className="flex flex-col">
                    {error && <div className="px-3 py-1 text-xs text-red-600 dark:text-red-400" role="alert" data-testid="copilot-cli-error">{error}</div>}
                    {sessions.length === 0 && (
                        <div className="px-3 py-2 text-xs text-ink-faint" data-testid="copilot-cli-empty">{tr('chat.noCopilotCliSessions')}</div>
                    )}
                    {sessions.map(session => {
                        const updated = session.updatedAt ? timestampDate(session.updatedAt).toISOString() : undefined;
                        const importing = importingId === session.sessionId;
                        return (
                            <button
                                key={session.sessionId}
                                type="button"
                                className={cn(
                                    'w-full text-left px-3 py-1.5 flex items-center gap-2 hover:bg-panel dark:hover:bg-hover-dark transition-colors',
                                    importing && 'opacity-60',
                                )}
                                onClick={() => { void open(session); }}
                                disabled={!!importingId}
                                title={allFolders ? `${session.title}\n${session.folder}` : session.title}
                                data-testid="copilot-cli-row"
                                data-session-id={session.sessionId}
                            >
                                <span className="shrink-0 text-[9px] font-mono font-semibold px-1 py-px rounded border border-line-strong dark:border-[#4a4a4a] text-[#606060] dark:text-ink-dark-soft">{tr('chat.cli')}</span>
                                <span className="flex-1 min-w-0">
                                    <span className="block truncate text-[13px] text-ink dark:text-ink-dark">{session.title}</span>
                                    {allFolders && <span className="block truncate text-[11px] text-ink-faint">{session.folder}</span>}
                                </span>
                                <span className="shrink-0 text-[11px] text-ink-faint">{importing ? tr('chat.opening') : formatRelativeTime(updated)}</span>
                            </button>
                        );
                    })}
                </div>
            )}
        </div>
    );
}
