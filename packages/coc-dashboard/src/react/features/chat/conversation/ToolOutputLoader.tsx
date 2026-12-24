/**
 * Full tool output on demand. History reads cut each call's result (see api/toolOutputLimit.ts); a call that was cut
 * reads its turn once, whole, when the user opens it. Calls of one turn share that read, and a finished read is kept.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { mayBeCutOutput } from '../../../api/toolOutputLimit';

export interface FullToolOutput {
    result?: string;
    error?: string;
}

/** Reads the whole output of one call; `undefined` when the turn has no such call. */
export type ToolOutputLoader = (turnIndex: number, callId: string) => Promise<FullToolOutput | undefined>;

const ToolOutputLoaderContext = createContext<ToolOutputLoader | undefined>(undefined);

export const ToolOutputLoaderProvider: React.Provider<ToolOutputLoader | undefined> = ToolOutputLoaderContext.Provider;

/** A loader that reads each turn once and hands every call of it out of that read. A failed read is not kept. */
export function createToolOutputLoader(readTurn: (turnIndex: number) => Promise<{ toolCalls?: Array<{ id?: string; result?: unknown; error?: unknown }> } | undefined>): ToolOutputLoader {
    const turns = new Map<number, Promise<Awaited<ReturnType<typeof readTurn>>>>();
    return async (turnIndex, callId) => {
        let read = turns.get(turnIndex);
        if (!read) {
            read = readTurn(turnIndex);
            turns.set(turnIndex, read);
            read.catch(() => { if (turns.get(turnIndex) === read) {turns.delete(turnIndex);} });
        }
        const call = (await read)?.toolCalls?.find(c => c.id === callId);
        if (!call) {return undefined;}
        return {
            ...(typeof call.result === 'string' ? { result: call.result } : {}),
            ...(typeof call.error === 'string' ? { error: call.error } : {}),
        };
    };
}

export interface FullToolOutputState {
    /** The call as it should render: whole once loaded, the cut one before. */
    call: { result?: string; error?: string };
    /** The result may have been cut, so the shown size is a lower bound until it loads. */
    mayBeCut: boolean;
    loading: boolean;
    failed: boolean;
    retry: () => void;
}

/** Loads the whole output of a call that may have been cut, once `wanted` (the call is open, or its output is). */
export function useFullToolOutput(
    call: { id?: string; toolName?: string; name?: string; result?: string; error?: string; status?: string },
    turnIndex: number | undefined,
    wanted: boolean,
): FullToolOutputState {
    const loader = useContext(ToolOutputLoaderContext);
    const mayBeCut = !!loader && turnIndex !== undefined && !!call.id && call.status === 'completed'
        && (mayBeCutOutput(call.result, call.toolName ?? call.name) || mayBeCutOutput(call.error, call.toolName ?? call.name));
    const [loaded, setLoaded] = useState<{ key: string; output: FullToolOutput | undefined } | null>(null);
    const [failedKey, setFailedKey] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const key = `${turnIndex}|${call.id}`;
    const inFlight = useRef<string | null>(null);

    useEffect(() => {
        if (!wanted || !mayBeCut || !loader || turnIndex === undefined || !call.id) {return;}
        if (loaded?.key === key) {return;}
        const flight = `${key}|${attempt}`;
        if (inFlight.current === flight) {return;}
        inFlight.current = flight;
        let live = true;
        setFailedKey(null);
        loader(turnIndex, call.id).then(
            output => { if (live) {setLoaded({ key, output });} },
            () => { if (live) {setFailedKey(key);} },
        );
        return () => { live = false; if (inFlight.current === flight) {inFlight.current = null;} };
    }, [wanted, mayBeCut, loader, turnIndex, call.id, key, attempt, loaded?.key]);

    const retry = useCallback(() => { setFailedKey(null); setAttempt(n => n + 1); }, []);
    const done = loaded?.key === key ? loaded.output : undefined;
    const effective = useMemo(
        () => ({ result: done?.result ?? call.result, error: done?.error ?? call.error }),
        [done, call.result, call.error],
    );
    const failed = wanted && mayBeCut && failedKey === key;
    return {
        call: effective,
        mayBeCut: mayBeCut && loaded?.key !== key,
        loading: wanted && mayBeCut && loaded?.key !== key && !failed,
        failed,
        retry,
    };
}
