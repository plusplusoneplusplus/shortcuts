/**
 * Stall rule for a running reply: no new stream output for 3 minutes while no
 * tool call is open. A long tool call that has started but not finished is
 * work in progress, not a stall. Display only; nothing here cancels a chat.
 */
import { useEffect, useRef, useState } from 'react';
import type { ClientConversationTurn } from '../../types/dashboard';

export const STREAM_STALL_MS = 3 * 60_000;
const TICK_MS = 15_000;

/** Whole minutes of silence once the rule says stalled, else null. */
export function stalledMinutes(nowMs: number, lastActivityMs: number, hasOpenToolCall: boolean): number | null {
    if (hasOpenToolCall) return null;
    const idle = nowMs - lastActivityMs;
    return idle >= STREAM_STALL_MS ? Math.floor(idle / 60_000) : null;
}

/** List rows: minutes since the server last saw output from a running chat, once the stall rule holds. */
export function listStalledMinutes(status: string | undefined, lastOutputAt: string | undefined, nowMs: number): number | null {
    if (status !== 'running' || !lastOutputAt) return null;
    const at = Date.parse(lastOutputAt);
    return Number.isFinite(at) ? stalledMinutes(nowMs, at, false) : null;
}

function lastAssistant(turns: readonly ClientConversationTurn[]): ClientConversationTurn | undefined {
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i].role === 'assistant') return turns[i];
    return undefined;
}

/** A tool call is open when it started and no finish item or status has followed. */
export function hasOpenToolCall(turns: readonly ClientConversationTurn[]): boolean {
    const turn = lastAssistant(turns);
    if (!turn) return false;
    const open = new Set<string>();
    for (const item of turn.timeline ?? []) {
        const call = item.toolCall;
        if (!call?.id) continue;
        if (item.type === 'tool-start' && call.status === 'running') open.add(call.id);
        else if (item.type === 'tool-complete' || item.type === 'tool-failed') open.delete(call.id);
    }
    return open.size > 0;
}

/** Changes whenever the streaming reply gains text, a tool event or a tool progress note. */
export function streamActivitySignature(turns: readonly ClientConversationTurn[]): string {
    const turn = lastAssistant(turns);
    if (!turn) return '';
    let progress = 0;
    for (const item of turn.timeline ?? []) progress += (item.toolCall as { progressMessage?: string } | undefined)?.progressMessage?.length ?? 0;
    return `${turns.length}|${turn.content?.length ?? 0}|${turn.timeline?.length ?? 0}|${progress}`;
}

/** Minutes without new output for a running reply, or null while it is moving. */
export function useStreamStall(turns: readonly ClientConversationTurn[], running: boolean): number | null {
    const signature = streamActivitySignature(turns);
    const openTool = hasOpenToolCall(turns);
    const lastActivityRef = useRef(Date.now());
    const seenRef = useRef(signature);
    if (seenRef.current !== signature || !running || openTool) {
        seenRef.current = signature;
        lastActivityRef.current = Date.now();
    }
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!running) return;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), TICK_MS);
        return () => clearInterval(timer);
    }, [running, signature, openTool]);
    return running ? stalledMinutes(now, lastActivityRef.current, openTool) : null;
}
