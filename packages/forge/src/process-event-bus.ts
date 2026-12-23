import { EventEmitter } from 'node:events';
import type { ProcessStore, ProcessOutputEvent } from './process-store';

export type ProcessEventBus = Pick<ProcessStore,
    'onProcessOutput' | 'emitProcessOutput' | 'emitProcessComplete' | 'emitProcessEvent'> & {
    /** When a running process last produced output; now while a tool call is open. Undefined if none seen. */
    getLastOutputAt(id: string): number | undefined;
    /** {@link getLastOutputAt} of every process still producing output, as ISO times by id. */
    lastOutputTimes(): Record<string, string>;
};

/** A bus belongs to one store; completing a process releases its emitter. */
export function createProcessEventBus(): ProcessEventBus {
    const emitters = new Map<string, EventEmitter>();
    const activity = new Map<string, { at: number; openTools: Set<string> }>();
    const note = (id: string, event: ProcessOutputEvent) => {
        let entry = activity.get(id);
        if (!entry) { entry = { at: 0, openTools: new Set() }; activity.set(id, entry); }
        entry.at = Date.now();
        if (!event.toolCallId) return;
        if (event.type === 'tool-start') entry.openTools.add(event.toolCallId);
        else if (event.type === 'tool-complete' || event.type === 'tool-failed') entry.openTools.delete(event.toolCallId);
    };
    function getOrCreateEmitter(id: string): EventEmitter {
        let emitter = emitters.get(id);
        if (!emitter) {
            emitter = new EventEmitter();
            emitters.set(id, emitter);
        }
        return emitter;
    }
    function getLastOutputAt(id: string): number | undefined {
        const entry = activity.get(id);
        if (!entry) return undefined;
        return entry.openTools.size > 0 ? Date.now() : entry.at;
    }

    return {
        onProcessOutput(id, callback) {
            const emitter = getOrCreateEmitter(id);
            const listener = (event: ProcessOutputEvent) => callback(event);
            emitter.on('output', listener);
            return () => { emitter.removeListener('output', listener); };
        },
        emitProcessOutput(id, content) {
            const event = { type: 'chunk', content } satisfies ProcessOutputEvent;
            note(id, event);
            getOrCreateEmitter(id).emit('output', event);
        },
        emitProcessComplete(id, status, duration) {
            activity.delete(id);
            const emitter = emitters.get(id);
            if (!emitter) return;
            emitter.emit('output', { type: 'complete', status, duration } satisfies ProcessOutputEvent);
            emitters.delete(id);
        },
        emitProcessEvent(id, event) {
            note(id, event);
            getOrCreateEmitter(id).emit('output', event);
        },
        getLastOutputAt,
        lastOutputTimes() {
            return Object.fromEntries([...activity.keys()].map(id => [id, new Date(getLastOutputAt(id)!).toISOString()]));
        },
    };
}
