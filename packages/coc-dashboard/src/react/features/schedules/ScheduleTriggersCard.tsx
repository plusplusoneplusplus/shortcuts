import { useCallback, useEffect, useState } from 'react';
import { describeRepoEventTrigger, type RepoEventTrigger, type ScheduleEventsResponse } from '@plusplusoneplusplus/coc-shared/coc';
import { Button } from '../../ui';
import { copyToClipboard, formatRelativeTime } from '../../utils/format';
import { getApiBase } from '../../utils/config';
import { useCocClient } from '../../repos/cloneRouting';
import { getCocClientFor } from '../../api/cocClient';
import { describeScheduleTimer, type Schedule } from './scheduleTypes';
import { RepoEventTriggerEditor } from './RepoEventTriggerEditor';
import { schedulesApi } from '../../api/automations';
import { tr } from '../../../i18n';

const SKIP_REASON_LABELS: Record<string, string> = {
    filtered: tr('schedules.filtersDidNotMatch'),
    duplicate: tr('schedules.alreadyHandled'),
    'loop-guard': tr('schedules.aRunWasInProgress'),
    cap: tr('schedules.hourlyCapReached'),
    'queue-full': tr('schedules.queueFull'),
};

const dtClass = 'text-[#656d76] dark:text-[#777] whitespace-nowrap font-medium';
const ddClass = 'text-[#1f2328] dark:text-[#cccccc] min-w-0 m-0';
const mutedClass = 'text-[#656d76] dark:text-[#848484]';
const linkClass = 'text-xs text-[#5b4bdb] dark:text-[#4fc3f7] hover:underline';

/** The URL an external caller POSTs to, with `Authorization: Bearer <token>`. */
export function buildFireUrl(firePath: string): string {
    return `${window.location.origin}${getApiBase()}${firePath}`;
}

export function buildCurlSnippet(url: string, token: string): string {
    return `curl -X POST '${url}' \\\n  -H 'Authorization: Bearer ${token}' \\\n  -H 'Content-Type: application/json' \\\n  -d '{"text":"optional context for this run"}'`;
}

export interface ScheduleTriggersCardProps {
    schedule: Schedule;
    workspaceId: string;
    baseUrl?: string;
    /** Called after a trigger changed, so the host reloads the schedule. */
    onChanged: () => void;
}

/** What starts this automation: timer, repo events and the API trigger. */
export function ScheduleTriggersCard({ schedule, workspaceId, baseUrl, onChanged }: ScheduleTriggersCardProps) {
    const workspaceClient = useCocClient(workspaceId);
    const client = baseUrl ? getCocClientFor(baseUrl) : workspaceClient;
    const events: RepoEventTrigger[] = schedule.events ?? [];
    const [editingEvents, setEditingEvents] = useState(false);
    const [eventStatus, setEventStatus] = useState<ScheduleEventsResponse | null>(null);
    const [showSkips, setShowSkips] = useState(false);
    const [token, setToken] = useState<string | null>(null);
    const [apiBusy, setApiBusy] = useState(false);
    const [apiError, setApiError] = useState<string | null>(null);
    const [copied, setCopied] = useState<string | null>(null);

    const hasEvents = events.length > 0;
    useEffect(() => {
        if (!hasEvents) {
            setEventStatus(null);
            return;
        }
        let cancelled = false;
        schedulesApi(client).events(workspaceId, schedule.id)
            .then(res => { if (!cancelled) setEventStatus(res); })
            .catch(() => { if (!cancelled) setEventStatus(null); });
        return () => { cancelled = true; };
    }, [client, workspaceId, schedule.id, hasEvents]);

    const [policyBusy, setPolicyBusy] = useState(false);
    const onePerItem = schedule.chatPolicy === 'one-per-item';
    // Only PR and issue events have an item whose chat a later run can continue.
    const canReuseChats = schedule.targetType !== 'script'
        && events.some(t => t.event === 'pull_request' || t.event === 'issues');
    const toggleChatPolicy = useCallback(async () => {
        setPolicyBusy(true);
        try {
            await schedulesApi(client).update(workspaceId, schedule.id, { chatPolicy: onePerItem ? 'new-per-run' : 'one-per-item' });
            onChanged();
        } finally {
            setPolicyBusy(false);
        }
    }, [client, workspaceId, schedule.id, onePerItem, onChanged]);

    const saveEvents = useCallback(async (next: RepoEventTrigger[]) => {
        await schedulesApi(client).update(workspaceId, schedule.id, { events: next });
        setEditingEvents(false);
        onChanged();
    }, [client, workspaceId, schedule.id, onChanged]);

    const generateToken = useCallback(async () => {
        setApiBusy(true);
        setApiError(null);
        try {
            const res = await schedulesApi(client).createApiToken(workspaceId, schedule.id);
            setToken(res.token);
            onChanged();
        } catch (err) {
            setApiError(err instanceof Error ? err.message : String(err));
        } finally {
            setApiBusy(false);
        }
    }, [client, workspaceId, schedule.id, onChanged]);

    const turnOffApi = useCallback(async () => {
        setApiBusy(true);
        setApiError(null);
        try {
            await schedulesApi(client).deleteApiToken(workspaceId, schedule.id);
            setToken(null);
            onChanged();
        } catch (err) {
            setApiError(err instanceof Error ? err.message : String(err));
        } finally {
            setApiBusy(false);
        }
    }, [client, workspaceId, schedule.id, onChanged]);

    const copy = (key: string, text: string) => {
        void copyToClipboard(text).then(() => setCopied(key));
    };

    const fireUrl = schedule.api || token ? buildFireUrl(client.schedules.firePath(workspaceId, schedule.id)) : '';
    const source = eventStatus?.source;
    const skips = eventStatus?.skips ?? [];

    return (
        <section className="bg-white dark:bg-[#1e1e1e] border border-[#d0d7de] dark:border-[#3c3c3c] rounded-md overflow-hidden" data-testid="schedule-triggers">
            <header className="px-4 py-2.5 text-xs font-semibold text-[#1f2328] dark:text-[#cccccc] bg-[#f6f8fa] dark:bg-[#252526] border-b border-[#d0d7de] dark:border-[#3c3c3c]">
                {tr('schedules.triggers')}
            </header>
            <div className="px-4 py-3">
                <dl className="grid grid-cols-[120px_1fr] gap-x-4 gap-y-3 text-xs items-baseline">
                    <dt className={dtClass}>{tr('schedules.timer')}</dt>
                    <dd className={ddClass} data-testid="trigger-timer">
                        {schedule.cron ? (
                            <>
                                <span className="block">{describeScheduleTimer(schedule) ?? schedule.cron}</span>
                                <code className="text-[10px] font-mono bg-[#eaeef2] dark:bg-[#252526] px-1.5 py-0.5 rounded inline-block mt-0.5">
                                    {schedule.cron}
                                </code>
                            </>
                        ) : (
                            <span className={mutedClass}>{tr('common.none')}</span>
                        )}
                    </dd>

                    <dt className={dtClass}>{tr('schedules.repoEvents')}</dt>
                    <dd className={ddClass} data-testid="trigger-events">
                        {editingEvents ? (
                            <RepoEventTriggerEditor
                                triggers={events}
                                onSave={saveEvents}
                                onCancel={() => setEditingEvents(false)}
                            />
                        ) : (
                            <div className="flex flex-col gap-1.5">
                                <div className="flex flex-wrap items-center gap-1">
                                    {events.length === 0 && <span className={mutedClass}>{tr('common.none')}</span>}
                                    {events.map((t, i) => (
                                        <span
                                            key={i}
                                            className="text-[11px] px-[7px] py-px rounded-full bg-[#eeecfc] dark:bg-[#2b2752] text-[#5b4bdb] dark:text-[#4fc3f7] leading-4"
                                            data-testid={`event-chip-${i}`}
                                        >
                                            {describeRepoEventTrigger(t)}
                                        </span>
                                    ))}
                                    <button type="button" className={`${linkClass} ml-1`} onClick={() => setEditingEvents(true)} data-testid="edit-events-btn">
                                        {events.length ? tr('common.edit') : tr('common.add')}
                                    </button>
                                </div>
                                {canReuseChats && (
                                    <label className="flex items-center gap-1.5 cursor-pointer" data-testid="chat-policy">
                                        <input
                                            type="checkbox"
                                            checked={onePerItem}
                                            disabled={policyBusy}
                                            onChange={() => { void toggleChatPolicy(); }}
                                            data-testid="chat-policy-toggle"
                                        />
                                        <span>{tr('schedules.continueOneChatPerPrOr')}</span>
                                        <span className={mutedClass}>{tr('schedules.laterEventsOnItGoInto')}</span>
                                    </label>
                                )}
                                {source && (
                                    <span className={source.state === 'ok' ? mutedClass : 'text-[#9a6700] dark:text-amber-300'} data-testid="event-source-status">
                                        {source.state === 'ok' && (source.lastPolledAt
                                            ? tr('schedules.watchingRepoCheckedTime', { repo: source.repo ?? tr('schedules.repoLower'), time: formatRelativeTime(source.lastPolledAt) })
                                            : tr('schedules.watchingRepo', { repo: source.repo ?? tr('schedules.repoLower') }))}
                                        {source.state === 'idle' && tr('schedules.notWatchingTheAutomationIsPaused')}
                                        {(source.state === 'unavailable' || source.state === 'error') && tr('schedules.notWatchingReason', { reason: source.reason ?? tr('schedules.unknownError') })}
                                    </span>
                                )}
                                {skips.length > 0 && (
                                    <div>
                                        <button type="button" className={linkClass} onClick={() => setShowSkips(s => !s)} data-testid="event-skips-toggle">
                                            {tr('schedules.valueCountSkippedEvents', { count: skips.length, value: showSkips ? tr('schedules.hide') : tr('schedules.show') })}
                                        </button>
                                        {showSkips && (
                                            <ul className="mt-1 flex flex-col gap-0.5" data-testid="event-skips">
                                                {skips.map((s, i) => (
                                                    <li key={i} className={mutedClass}>
                                                        <a href={s.url} target="_blank" rel="noreferrer" className="text-[#1f2328] dark:text-[#cccccc] hover:underline">{s.summary}</a>
                                                        {` · ${SKIP_REASON_LABELS[s.reason] ?? s.reason} · ${formatRelativeTime(s.at)}`}
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}
                    </dd>

                    <dt className={dtClass}>{tr('schedules.api')}</dt>
                    <dd className={ddClass} data-testid="trigger-api">
                        <div className="flex flex-wrap items-center gap-2">
                            {schedule.api ? (
                                <span>{tr('schedules.onSinceCreatedAt', { createdAt: formatRelativeTime(schedule.api.createdAt) })}</span>
                            ) : (
                                <span className={mutedClass}>{tr('common.off')}</span>
                            )}
                            <Button size="sm" variant="secondary" disabled={apiBusy} onClick={generateToken} data-testid="api-token-btn">
                                {schedule.api ? tr('schedules.regenerateToken') : tr('schedules.generateToken')}
                            </Button>
                            {schedule.api && (
                                <Button size="sm" variant="secondary" disabled={apiBusy} onClick={turnOffApi} data-testid="api-off-btn">
                                    {tr('schedules.turnOff')}
                                </Button>
                            )}
                        </div>
                        {apiError && <div className="mt-1 text-[#cf222e]" role="alert">{apiError}</div>}
                        {token && (
                            <div className="mt-2 flex flex-col gap-1.5 p-2.5 rounded border border-[#d4a72c] bg-[#fff8c5] dark:bg-amber-900/30 dark:border-amber-700/60" data-testid="api-token-reveal">
                                <span>{tr('schedules.copyThisTokenNowItIs')}</span>
                                <div className="flex items-center gap-2">
                                    <code className="font-mono text-[11px] break-all flex-1" data-testid="api-token-value">{token}</code>
                                    <button type="button" className={linkClass} onClick={() => copy('token', token)}>{copied === 'token' ? tr('common.copied') : tr('common.copy')}</button>
                                </div>
                                <pre className="font-mono text-[10px] whitespace-pre-wrap break-all bg-white/60 dark:bg-black/20 p-1.5 rounded m-0" data-testid="api-curl">
                                    {buildCurlSnippet(fireUrl, token)}
                                </pre>
                                <div className="flex items-center gap-3">
                                    <button type="button" className={linkClass} onClick={() => copy('curl', buildCurlSnippet(fireUrl, token))}>{copied === 'curl' ? tr('common.copied') : tr('schedules.copyCurl')}</button>
                                    <button type="button" className={linkClass} onClick={() => setToken(null)}>{tr('common.done')}</button>
                                </div>
                            </div>
                        )}
                        {schedule.api && !token && (
                            <code className="block mt-1 text-[10px] font-mono break-all text-[#656d76] dark:text-[#848484]" data-testid="api-fire-url">
                                {tr('schedules.postFireUrl', { fireUrl })}
                            </code>
                        )}
                    </dd>
                </dl>
            </div>
        </section>
    );
}
