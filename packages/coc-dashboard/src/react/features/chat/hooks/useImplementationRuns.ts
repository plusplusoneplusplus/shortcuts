/**
 * Implementation runs recorded on a plan chat (`metadata.implementations`):
 * keeps their PR-gate records in sync and resolves each run's live status,
 * from the queue when it is there and from its owning server otherwise.
 */

import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react';
import type { CocClient } from '../../../api/coc-client';
import { getCocClientForWorkspace } from '../../../repos/cloneRegistry';
import type { QueueContextState } from '../../../contexts/QueueContext';
import type { ImplementationRecord, ExistingRun, RunLiveStatus } from '../ImplementPlanCard';
import { mergeImplementationPrAnnotations, parseImplementationPrAnnotation } from '../implementation-pr-sync';
import { chatReads } from '../../../api/chatReads';
import { chatRpc } from '../../../api/chatRpc';
import type { JsonObject } from '@bufbuild/protobuf';

export interface UseImplementationRunsOptions {
    client: CocClient;
    processId: string | null | undefined;
    taskId: string;
    // Loosely typed task record, as `ChatDetail` holds it.
    task: any;
    setTask: Dispatch<SetStateAction<any>>;
    /** Set when the chat belongs to a remote owner; its runs are not in the local queue. */
    scopedOwner: unknown;
    queueState: Pick<QueueContextState, 'queued' | 'running' | 'history'>;
}

export function useImplementationRuns({ client, processId, taskId, task, setTask, scopedOwner, queueState }: UseImplementationRunsOptions): ExistingRun[] {
    const rawImplementations: ImplementationRecord[] = useMemo(() => {
        const impls = task?.metadata?.implementations;
        return Array.isArray(impls) ? impls : [];
    }, [task?.metadata?.implementations]);

    useEffect(() => {
        if (!processId) return;
        const gatedRuns = rawImplementations.filter(run =>
            run.prGateChainId && run.prState !== 'merged',
        );
        if (gatedRuns.length === 0) return;

        let cancelled = false;
        let syncing = false;
        const syncPrRecords = async () => {
            if (syncing) return;
            syncing = true;
            try {
                const annotations = await Promise.all(gatedRuns.map(async (run) => {
                    const runClient = run.isRemoteTarget
                        ? getCocClientForWorkspace(run.targetWorkspaceId)
                        : client;
                    try {
                        const data = await chatReads(runClient).get(run.processId, { exclude: 'conversation' });
                        return parseImplementationPrAnnotation(data?.process?.metadata?.implementationPr);
                    } catch (error) {
                        console.warn(`Failed to read implementation PR state for ${run.processId}:`, error);
                        return undefined;
                    }
                }));
                if (cancelled) return;

                const byProcessId = Object.fromEntries(gatedRuns.flatMap((run, index) => {
                    const annotation = annotations[index];
                    return annotation ? [[run.processId, annotation]] : [];
                }));
                if (Object.keys(byProcessId).length === 0) return;

                const source = await chatReads(client).get(processId, { exclude: 'conversation' });
                const current = Array.isArray(source?.process?.metadata?.implementations)
                    ? source.process.metadata.implementations as ImplementationRecord[]
                    : rawImplementations;
                const updated = mergeImplementationPrAnnotations(current, byProcessId);
                if (updated === current || cancelled) return;

                const response = await chatRpc(client).updateChat({
                    chat: { id: processId, metadata: { implementations: updated } as unknown as JsonObject },
                    updateMask: { paths: ['metadata'] },
                });
                if (!cancelled) {
                    setTask((prev: any) => prev ? {
                        ...prev,
                        metadata: response.chat?.metadata ?? {
                            ...prev.metadata,
                            implementations: updated,
                        },
                    } : prev);
                }
            } catch (error) {
                console.warn('Failed to synchronize implementation PR record:', error);
            } finally {
                syncing = false;
            }
        };

        void syncPrRecords();
        const timer = setInterval(() => { void syncPrRecords(); }, 60_000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [client, processId, rawImplementations]);

    // Resolve live status for each recorded implementation from the queue context
    const existingRuns: ExistingRun[] = useMemo(() => {
        if (rawImplementations.length === 0) return [];
        const allTasks = scopedOwner ? [] : [...queueState.queued, ...queueState.running, ...queueState.history];
        return rawImplementations.map((rec) => {
            const bareId = rec.processId.startsWith('queue_') ? rec.processId.slice(6) : rec.processId;
            const found = allTasks.find((t: any) => t.id === bareId || t.id === rec.processId);
            let liveStatus: RunLiveStatus = 'unknown';
            if (found) {
                const s = found.status as string;
                if (s === 'queued' || s === 'running' || s === 'completed' || s === 'failed' || s === 'cancelled') {
                    liveStatus = s;
                }
            }
            return { ...rec, liveStatus };
        });
    }, [rawImplementations, queueState.queued, queueState.running, queueState.history, scopedOwner]);

    // One-time fetch for implementation runs not found in queue state
    const implFetchedRef = useRef(false);
    useEffect(() => {
        if (implFetchedRef.current || rawImplementations.length === 0) return;
        const unknown = existingRuns.filter(r => r.liveStatus === 'unknown');
        if (unknown.length === 0) return;
        implFetchedRef.current = true;
        Promise.all(
            unknown.map(async (run) => {
                // Remote runs live on the target server, so resolve their status via
                // the target-routed client; local runs use the default client (AC-05).
                const runClient = run.isRemoteTarget
                    ? getCocClientForWorkspace(run.targetWorkspaceId)
                    : client;
                try {
                    const data = await chatReads(runClient).get(run.processId, { exclude: 'conversation' });
                    return { processId: run.processId, status: data?.process?.status as RunLiveStatus ?? 'unknown' };
                } catch {
                    return { processId: run.processId, status: 'unknown' as RunLiveStatus };
                }
            }),
        ).then((results) => {
            const statusMap = Object.fromEntries(results.map(r => [r.processId, r.status]));
            setTask((prev: any) => {
                if (!prev) return prev;
                const impls = Array.isArray(prev.metadata?.implementations) ? prev.metadata.implementations : [];
                const updatedImpls = impls.map((rec: ImplementationRecord) => ({
                    ...rec,
                    _resolvedStatus: statusMap[rec.processId] ?? undefined,
                }));
                return { ...prev, metadata: { ...prev.metadata, implementations: updatedImpls, _implStatusMap: statusMap } };
            });
        });
    }, [rawImplementations, existingRuns]); // eslint-disable-line react-hooks/exhaustive-deps

    // Merge fetched statuses into existingRuns
    const resolvedRuns: ExistingRun[] = useMemo(() => {
        const statusMap = task?.metadata?._implStatusMap as Record<string, RunLiveStatus> | undefined;
        if (!statusMap) return existingRuns;
        return existingRuns.map(run => ({
            ...run,
            liveStatus: run.liveStatus === 'unknown' ? (statusMap[run.processId] ?? 'unknown') : run.liveStatus,
        }));
    }, [existingRuns, task?.metadata?._implStatusMap]);

    // Reset impl-fetch guard when switching tasks
    useEffect(() => { implFetchedRef.current = false; }, [taskId]);

    return resolvedRuns;
}
