import { useEffect, useState } from 'react';
import { Button, Spinner } from '../ui';
import { PendingTaskPayload, MetaRow, FilePathValue } from './PendingTaskPayload';
import { useQueue } from '../contexts/QueueContext';
import { QueuedTaskProvider, useQueueDetailsOwner } from './QueuedTaskProvider';
import { ProviderBadge, getTaskProviderBadgeProvider } from '../features/chat/ProviderBadge';
import { readResolvedPrompt } from '../queue/queueRpc';
import { tr } from '../../i18n';

export interface PendingTaskInfoPanelProps {
    task: any;
    workspaceId?: string;
    sourceSelectionId?: string;
    sourceBaseUrl?: string;
    onCancel: () => void;
    onMoveToTop: () => void;
}

export function PendingTaskInfoPanel({ task: sourceTask, workspaceId, sourceSelectionId, sourceBaseUrl, onCancel, onMoveToTop }: PendingTaskInfoPanelProps) {
    const [updatedTask, setUpdatedTask] = useState<any>(null);
    useEffect(() => { setUpdatedTask(null); }, [sourceTask]);
    const task = updatedTask ?? sourceTask;
    const { client } = useQueueDetailsOwner({ workspaceId: workspaceId ?? task?.repoId, sourceSelectionId, sourceBaseUrl });
    const [resolvedPrompt, setResolvedPrompt] = useState<any>(null);
    const { state: queueState } = useQueue();

    const queuePosition = task?.id
        ? queueState.queued.findIndex((t: any) => t.id === task.id) + 1
        : 0;
    const queueTotal = queueState.queued.length;

    useEffect(() => {
        setResolvedPrompt(null);
        if (!task?.id || !client) return;
        let cancelled = false;
        readResolvedPrompt(client, task.id)
            .then((data: any) => { if (!cancelled && data) setResolvedPrompt(data); })
            .catch(() => { /* non-fatal */ });
        return () => { cancelled = true; };
    }, [task?.id, client]);

    if (!task) {
        return (
            <div className="flex items-center gap-2 text-[#848484] text-sm">
                <Spinner size="sm" />{' '}{tr('tasks.loadingTaskInfo')}
            </div>
        );
    }

    const name = task.displayName || task.type || tr('tasks.pendingTask');
    const priorityIcons: Record<string, string> = { high: '🔥', normal: '➖', low: '🔽' };
    const priorityLabel = task.priority || 'normal';
    const created = task.createdAt ? new Date(task.createdAt).toLocaleString() : '';
    const model = task.config?.model || '';
    // `effortTier` is consumed at enqueue; `afterEffortTier` is what survives on the task config. Auto tasks have no
    // model until execution picks a provider, so the tier is the only honest thing to show in the Model row's place.
    const effortTier = task.config?.afterEffortTier || task.config?.effortTier || '';
    const workingDir = task.payload?.workingDirectory || '';
    const planFilePath = task.payload?.planFilePath || '';
    const filePath = task.payload?.filePath || '';
    const repoId = task.repoId || '';
    const providerBadgeProvider = getTaskProviderBadgeProvider(task);

    return (
        <div className="pending-task-info space-y-5">
            <div className="flex items-center gap-2">
                <span className="text-2xl">⏳</span>
                <h2 className="text-lg font-semibold text-[#1e1e1e] dark:text-[#cccccc] m-0">{name}</h2>
            </div>

            {/* Metadata grid */}
            <div className="grid grid-cols-[140px_1fr] gap-x-4 gap-y-2 text-sm">
                <MetaRow label={tr('tasks.taskId')} value={task.id} />
                <MetaRow label={tr('tasks.type')} value={task.type || 'unknown'} />
                <MetaRow label={tr('tasks.priority')} value={`${priorityIcons[priorityLabel] || ''} ${priorityLabel}`} />
                {queuePosition > 0 && <MetaRow label={tr('tasks.queuePosition')} value={tr('tasks.queuePositionOfQueueTotal', { queuePosition, queueTotal })} />}
                {created && <MetaRow label={tr('tasks.created')} value={created} />}
                {model && <MetaRow label={tr('common.model')} value={model} />}
                {effortTier && <MetaRow label={tr('tasks.effortTier')} value={effortTier} />}
                {(providerBadgeProvider || (task.status === 'queued' && task.type === 'chat')) && (
                    <>
                        <span className="text-[#848484]">{tr('tasks.provider')}</span>
                        <span>{task.status === 'queued' && task.type === 'chat' && !task.payload?.processId && !task.payload?.resumedFrom
                            ? <QueuedTaskProvider task={task} workspaceId={workspaceId ?? task.repoId}
                                sourceSelectionId={sourceSelectionId} sourceBaseUrl={sourceBaseUrl}
                                provider={providerBadgeProvider} onUpdated={setUpdatedTask} />
                            : providerBadgeProvider && <ProviderBadge provider={providerBadgeProvider} />}</span>
                    </>
                )}
                {workingDir && <FilePathValue label={tr('tasks.workingDirectory')} value={workingDir} />}
                {planFilePath && <FilePathValue label={tr('tasks.planFile')} value={planFilePath} />}
                {filePath && <FilePathValue label={tr('tasks.file')} value={filePath} />}
                {repoId && <MetaRow label={tr('tasks.repoId')} value={repoId} breakAll />}
            </div>

            {/* Prompt / Payload */}
            <PendingTaskPayload task={task} />

            {/* Resolved Prompt (async-loaded) */}
            {resolvedPrompt && (resolvedPrompt.resolvedPrompt || resolvedPrompt.planFileContent || resolvedPrompt.promptFileContent) && (
                <details className="mt-4" data-testid="pending-task-resolved-prompt">
                    <summary className="cursor-pointer text-sm font-semibold text-[#1e1e1e] dark:text-[#cccccc]">{tr('tasks.fullPromptResolved')}</summary>
                    {resolvedPrompt.planFileContent && (
                        <div className="mt-2">
                            <span className="text-xs text-[#848484] font-semibold">{tr('tasks.planFileContent')}</span>
                            <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c] mt-1">
                                {resolvedPrompt.planFileContent}
                            </pre>
                        </div>
                    )}
                    {resolvedPrompt.promptFileContent && (
                        <div className="mt-2">
                            <span className="text-xs text-[#848484] font-semibold">{tr('tasks.promptFileContent')}</span>
                            <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c] mt-1">
                                {resolvedPrompt.promptFileContent}
                            </pre>
                        </div>
                    )}
                    {resolvedPrompt.resolvedPrompt && !resolvedPrompt.planFileContent && !resolvedPrompt.promptFileContent && (
                        <pre className="max-h-96 overflow-auto p-3 rounded-md text-xs whitespace-pre-wrap break-words text-[#1e1e1e] dark:text-[#cccccc] bg-[#f3f3f3] dark:bg-[#252526] border border-[#e0e0e0] dark:border-[#3c3c3c] mt-2">
                            {resolvedPrompt.resolvedPrompt}
                        </pre>
                    )}
                </details>
            )}

            {/* Action buttons */}
            <div className="flex gap-2 pt-2">
                <Button variant="danger" size="sm" onClick={onCancel}>{tr('tasks.cancelTask')}</Button>
                <Button variant="secondary" size="sm" onClick={onMoveToTop}>{tr('tasks.moveToTop')}</Button>
            </div>
        </div>
    );
}
