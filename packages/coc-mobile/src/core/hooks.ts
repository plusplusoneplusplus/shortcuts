/**
 * Headless React hooks over coc-client. They import React but nothing from
 * React Native or the DOM, so they can move into a shared package that the
 * web dashboard also uses.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AIProcess,
  CocClient,
  ConnectionStatus,
  QueueListResponse,
  WorkspaceInfo,
} from '@plusplusoneplusplus/coc-client';
import {
  appendUserTurn,
  applyStreamEvent,
  finishStreaming,
  isTerminalStatus,
  toChatTurns,
  type ChatTurn,
} from './chat';

export interface AsyncState<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  reload: () => void;
}

export function useAsync<T>(load: () => Promise<T>, deps: readonly unknown[]): AsyncState<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    load().then(
      value => { if (!cancelled) { setData(value); setError(undefined); } },
      err => { if (!cancelled) setError(errorMessage(err)); },
    ).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce(n => n + 1), []);
  return { data, error, loading, reload };
}

export function useWorkspaces(client: CocClient): AsyncState<WorkspaceInfo[]> {
  return useAsync(async () => (await client.workspaces.list()).workspaces, [client]);
}

export interface LiveWorkspace {
  queue: QueueListResponse | undefined;
  processes: AIProcess[];
  error: string | undefined;
  status: ConnectionStatus | undefined;
  reload: () => void;
}

/** Queue and recent chats of one workspace, kept fresh over the `/ws` event socket. */
export function useLiveWorkspace(client: CocClient, workspaceId: string): LiveWorkspace {
  const queue = useAsync(() => client.queue.list({ workspace: workspaceId }), [client, workspaceId]);
  const processes = useAsync(
    async () => (await client.processes.list({ workspace: workspaceId, exclude: 'conversation', limit: 30 })).processes,
    [client, workspaceId],
  );
  const [liveQueue, setLiveQueue] = useState<QueueListResponse>();
  const [status, setStatus] = useState<ConnectionStatus>();
  const reloadProcesses = processes.reload;

  useEffect(() => {
    setLiveQueue(undefined);
    const connection = client.events.connect({
      workspaceId,
      onStatusChange: setStatus,
      onMessage: event => {
        if (event.type === 'queue-updated' && event.queue) {
          const { queued, running, stats } = event.queue;
          setLiveQueue(prev => ({
            queued,
            running,
            stats: { ...(prev?.stats ?? {}), ...stats } as QueueListResponse['stats'],
          }));
        } else if (event.type.startsWith('process-') || event.type === 'processes-cleared') {
          reloadProcesses();
        }
      },
    });
    return () => connection.close();
  }, [client, workspaceId, reloadProcesses]);

  return {
    queue: liveQueue ?? queue.data,
    processes: processes.data ?? [],
    error: queue.error ?? processes.error,
    status,
    reload: () => { setLiveQueue(undefined); queue.reload(); processes.reload(); },
  };
}

export interface ChatState {
  process: AIProcess | undefined;
  turns: ChatTurn[];
  streaming: boolean;
  error: string | undefined;
  send: (content: string) => Promise<void>;
}

/** One conversation: history over REST, live reply over SSE, follow-ups over REST. */
export function useChat(client: CocClient, workspaceId: string, processId: string): ChatState {
  const [process, setProcess] = useState<AIProcess>();
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [streaming, setStreaming] = useState(false);
  const [error, setError] = useState<string>();
  const streamRef = useRef<{ close: () => void } | undefined>(undefined);

  const stopStream = useCallback(() => {
    streamRef.current?.close();
    streamRef.current = undefined;
    setStreaming(false);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const detail = await client.processes.get(processId, { workspace: workspaceId, turnsLimit: 30 });
      setProcess(detail.process);
      setTurns(toChatTurns(detail.process.conversationTurns));
      setError(undefined);
      return detail.process;
    } catch (err) {
      setError(errorMessage(err));
      return undefined;
    }
  }, [client, processId, workspaceId]);

  const startStream = useCallback(() => {
    streamRef.current?.close();
    setStreaming(true);
    const finish = () => {
      stopStream();
      setTurns(finishStreaming);
      void refresh();
    };
    streamRef.current = client.processes.stream(processId, {
      workspaceId,
      onEvent: () => {},
      onTypedEvent: (type, payload) => {
        if (type === 'status' && isTerminalStatus((payload as { status?: unknown })?.status)) {
          finish();
          return;
        }
        setTurns(prev => applyStreamEvent(prev, type, payload));
      },
      onDone: finish,
      onError: err => setError(errorMessage(err)),
    });
  }, [client, processId, workspaceId, refresh, stopStream]);

  useEffect(() => {
    let active = true;
    void refresh().then(loaded => {
      if (active && loaded && !isTerminalStatus(loaded.status)) startStream();
    });
    return () => { active = false; stopStream(); };
  }, [refresh, startStream, stopStream]);

  const send = useCallback(async (content: string) => {
    const text = content.trim();
    if (!text) return;
    setTurns(prev => appendUserTurn(prev, text));
    try {
      await client.processes.sendMessage(processId, { content: text }, { workspace: workspaceId });
      startStream();
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [client, processId, workspaceId, startStream]);

  return { process, turns, streaming, error, send };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : 'Something went wrong';
}
