/**
 * Moving a project's thread to another computer (`features.moveThreads`): the dialog that starts it, and the bar over
 * the thread while it moves or when CoC gave the move up.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { SandboxCapacityState, ThreadMoveState, type SandboxThread, type ThreadLocalFile, type ThreadMove } from '@plusplusoneplusplus/coc-api';
import { LOCAL_SANDBOX_SERVER_ID } from '@plusplusoneplusplus/coc-shared/coc';
import { getSpaCocClientErrorMessage } from '../../api/cocClient';
import { useMoveThreadsEnabled } from '../../hooks/feature-flags/useMoveThreadsEnabled';
import { sandboxRpc } from '../../repos/repoGroupService';
import { backgroundRefreshPaused } from '../../shared/backgroundRefresh';
import { formatFileSize } from '../../types/attachments';
import { Button, cn, Dialog } from '../../ui';
import { getHostname } from '../../utils/config';
import { fetchRemoteServers } from '../../utils/serverRegistry';
import { getRemoteServerEntry } from '../remote-shell/remoteConnectionStatus';
import { tr } from '../../../i18n';

const REFRESH_MS = 10_000;
const MOVING_REFRESH_MS = 2_000;
const QUIET = 'text-[#616161] dark:text-[#a0a0a0]';

interface Target {
    id: string;
    label: string;
    /** Free sandboxes there, or why none can be made. */
    note?: string;
    usable: boolean;
}

/** What the computer behind `baseUrl` says about making one more sandbox. */
async function askTarget(id: string, label: string, baseUrl?: string): Promise<Target> {
    try {
        const { state, max, active } = await sandboxRpc(baseUrl).getSandboxCapacity({});
        const refusal = state === SandboxCapacityState.FULL ? tr('projects.moveTargetFull')
            : state === SandboxCapacityState.LOW_DISK ? tr('projects.moveTargetLowDisk')
            : state === SandboxCapacityState.OFF && baseUrl ? tr('projects.moveTargetOff')
            : null;
        return { id, label, usable: !refusal, note: refusal ?? (max > 0 ? tr('projects.moveTargetFree', { count: Math.max(0, max - active) }) : undefined) };
    } catch (err) {
        return { id, label, usable: false, note: getSpaCocClientErrorMessage(err, tr('projects.moveTargetOffline')) };
    }
}

/** Every computer the thread could go to, but the one it is on. */
async function loadTargets(from: string): Promise<Target[]> {
    const servers = await fetchRemoteServers();
    return Promise.all([
        ...(from === LOCAL_SANDBOX_SERVER_ID ? [] : [askTarget(LOCAL_SANDBOX_SERVER_ID, getHostname() || tr('projects.thisComputer'))]),
        ...servers.filter(server => server.id !== from).map(server => server.status === 'online' && server.effectiveUrl
            ? askTarget(server.id, server.label || server.id, server.effectiveUrl)
            : { id: server.id, label: server.label || server.id, usable: false, note: tr('projects.moveTargetOffline') }),
    ]);
}

export function MoveThreadDialog({ projectId, thread, onClose, onStarted }: { projectId: string; thread: SandboxThread; onClose: () => void; onStarted: () => void }) {
    const [targets, setTargets] = useState<Target[] | null>(null);
    const [files, setFiles] = useState<ThreadLocalFile[] | null>(null);
    const [target, setTarget] = useState('');
    const [stay, setStay] = useState<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        let open = true;
        const failed = (err: unknown) => { if (open) setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotMoveTheThread'))); };
        loadTargets(thread.serverId).then(found => {
            if (!open) return;
            setTargets(found);
            setTarget(found.find(t => t.usable)?.id ?? '');
        }, failed);
        sandboxRpc().listThreadLocalFiles({ projectId, threadId: thread.id }).then(({ files: found }) => {
            if (!open) return;
            setFiles(found);
            setStay(new Set(found.filter(f => f.tooBig).map(f => f.path)));
        }, failed);
        return () => { open = false; };
    }, [projectId, thread.id, thread.serverId]);

    const move = async () => {
        setBusy(true);
        setError(null);
        try {
            await sandboxRpc().createThreadMove({ projectId, threadId: thread.id, serverId: target, leaveOut: [...stay] });
            onStarted();
            onClose();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotMoveTheThread')));
            setBusy(false);
        }
    };
    const toggle = (path: string) => setStay(old => {
        const next = new Set(old);
        if (!next.delete(path)) next.add(path);
        return next;
    });
    const chats = 1 + thread.sandboxChats.length;

    return (
        <Dialog open onClose={onClose} id="move-thread-dialog" title={tr('projects.moveThreadTitle', { title: thread.title })}
            footer={<>
                <Button variant="secondary" onClick={onClose}>{tr('common.cancel')}</Button>
                <Button onClick={() => void move()} disabled={busy || !target || files === null} data-testid="move-thread-confirm">{tr('projects.moveThread')}</Button>
            </>}>
            <div className="flex flex-col gap-3 text-[13px]">
                {targets === null && !error && <p className={QUIET}>{tr('common.loading')}</p>}
                {targets?.length === 0 && <p>{tr('projects.moveNoTargets')}</p>}
                {!!targets?.length && (
                    <div role="radiogroup" aria-label={tr('projects.moveTo')} className="flex flex-col gap-2">
                        {targets.map(t => (
                            <label key={t.id} data-testid="move-thread-target" className={cn('flex items-center gap-2.5 rounded-lg border px-3 py-2',
                                t.id === target ? 'border-[#5b4bdb] bg-[#f5f3ff] dark:bg-[#2a2740]' : 'border-[#e0e0e0] dark:border-[#3c3c3c]', !t.usable && 'opacity-60')}>
                                <input type="radio" name="move-thread-target" checked={t.id === target} disabled={!t.usable || busy} onChange={() => setTarget(t.id)} />
                                <span className="flex min-w-0 flex-col">
                                    <span className="truncate font-medium">{t.label}</span>
                                    {t.note && <span className={cn('text-[12px]', QUIET)}>{t.note}</span>}
                                </span>
                            </label>
                        ))}
                    </div>
                )}
                {chats > 1 && <p>{tr('projects.moveAllChats', { count: chats })}</p>}
                {!!files?.length && (
                    <details data-testid="move-thread-files">
                        <summary className="cursor-pointer">{tr('projects.moveLocalFiles', { moving: files.length - stay.size, count: files.length })}</summary>
                        <ul className="mt-1 max-h-40 overflow-y-auto">
                            {files.map(f => (
                                <li key={f.path}>
                                    <label className="flex items-center gap-2 py-0.5">
                                        <input type="checkbox" checked={!stay.has(f.path)} disabled={f.tooBig || busy} onChange={() => toggle(f.path)} />
                                        <span className="min-w-0 flex-1 truncate" title={f.path}>{f.path}</span>
                                        <span className={cn('flex-none text-[12px]', QUIET)}>{formatFileSize(Number(f.sizeBytes))}{f.tooBig && ` · ${tr('projects.moveFileTooBig')}`}</span>
                                    </label>
                                </li>
                            ))}
                        </ul>
                    </details>
                )}
                {error && <p role="alert" className="text-[#dc2626]">{error}</p>}
            </div>
        </Dialog>
    );
}

/** The move of `thread`, if it has one. `onChanged` runs when a move goes a step on, since the thread may be elsewhere then. */
export function useThreadMove(projectId: string, thread: SandboxThread | null, onChanged: () => void) {
    const enabled = useMoveThreadsEnabled() && thread !== null;
    const [moves, setMoves] = useState<ThreadMove[]>([]);
    const seen = moves.map(m => `${m.id} ${m.state}`).join();
    const load = useCallback(async () => {
        try {
            setMoves((await sandboxRpc().listThreadMoves({ projectId })).moves);
        } catch (err) {
            // The next look tries again; what was known stays until then.
            console.warn('[thread moves]', err);
        }
    }, [projectId]);
    useEffect(() => {
        if (!enabled) { setMoves([]); return; }
        void load();
        const timer = setInterval(() => { if (!backgroundRefreshPaused()) void load(); }, seen ? MOVING_REFRESH_MS : REFRESH_MS);
        return () => clearInterval(timer);
    }, [enabled, load, seen]);
    const before = useRef(seen);
    useEffect(() => {
        if (before.current === seen) return;
        before.current = seen;
        onChanged();
    }, [seen, onChanged]);
    return { enabled, move: moves.find(m => m.sandboxId === thread?.sandboxId) ?? null, reload: load };
}

function targetName(serverId: string): string {
    if (serverId === LOCAL_SANDBOX_SERVER_ID) return getHostname() || tr('projects.thisComputer');
    return getRemoteServerEntry(serverId)?.label || serverId;
}

export function ThreadMoveBar({ projectId, move, onChanged }: { projectId: string; move: ThreadMove; onChanged: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const machine = targetName(move.serverId);
    const failed = move.state === ThreadMoveState.FAILED;
    const cancellable = move.state === ThreadMoveState.PREPARING || move.state === ThreadMoveState.COPYING;
    const text = failed ? tr('projects.moveFailed', { machine, error: move.error })
        : move.state === ThreadMoveState.PREPARING ? tr('projects.movePreparing', { machine })
        : move.state === ThreadMoveState.COPYING ? tr('projects.moveCopying', { machine })
        : move.state === ThreadMoveState.CANCELLING ? tr('projects.moveCancelling')
        : tr('projects.moveFinishing', { machine });
    const remove = async () => {
        setBusy(true);
        setError(null);
        try {
            await sandboxRpc().deleteThreadMove({ projectId, id: move.id });
            onChanged();
        } catch (err) {
            setError(getSpaCocClientErrorMessage(err, tr('projects.couldNotCancelTheMove')));
        } finally {
            setBusy(false);
        }
    };
    return (
        <div role={failed ? 'alert' : 'status'} data-testid="thread-move-bar"
            className="flex flex-none items-center gap-2 border-b border-[#e0e0e0] bg-[#f7f7f7] px-4 py-1.5 text-[12px] dark:border-[#2b2b2b] dark:bg-[#1f1f1f]">
            <span className={cn('min-w-0 flex-1', failed ? 'text-[#dc2626]' : QUIET)}>
                {text}
                {!failed && move.error && ` ${tr('projects.moveTriesAgain', { error: move.error })}`}
                {error && <span className="text-[#dc2626]"> {error}</span>}
            </span>
            {(failed || cancellable) && (
                <button type="button" onClick={() => void remove()} disabled={busy} data-testid="thread-move-cancel" className="flex-none rounded px-1 text-[#4a3bcc] hover:underline disabled:opacity-50 dark:text-[#b4abff]">
                    {failed ? tr('common.dismiss') : tr('common.cancel')}
                </button>
            )}
        </div>
    );
}
