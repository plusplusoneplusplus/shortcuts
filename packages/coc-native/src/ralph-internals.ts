/** Shared by the Ralph wrappers (`ralph*.ts`); not part of the package's exports. */

import type { RalphSessionRecord } from './ralph';

const UNDEFINED = { $undefined: true };

/** JSON text with `undefined` object values kept as `{"$undefined":true}`. */
export function encode(value: unknown): string {
    return JSON.stringify(value, function (this: unknown, _key, v) {
        return v === undefined && !Array.isArray(this) ? UNDEFINED : v;
    });
}

function restoreUndefined(value: unknown): unknown {
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) value[i] = restoreUndefined(value[i]);
        return value;
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const keys = Object.keys(record);
        if (keys.length === 1 && record['$undefined'] === true) return undefined;
        for (const key of keys) record[key] = restoreUndefined(record[key]);
    }
    return value;
}

/** Native JSON text with its `undefined` markers restored. */
export function decode<T>(json: string): T {
    return restoreUndefined(JSON.parse(json)) as T;
}

/** Rethrows a tagged native failure as the error the TypeScript store threw. */
export function rethrowStoreError(err: unknown): never {
    const message = err instanceof Error ? err.message : String(err);
    const match = /^\[ralph-store:([^\]]+)\] ([\s\S]*)$/.exec(message);
    if (!match) throw err;
    const [, tag, text] = match;
    if (tag === 'type') throw new TypeError(text);
    const error = new Error(text) as Error & { statusCode?: number; code?: string };
    if (/^\d+$/.test(tag)) error.statusCode = Number(tag);
    else if (tag.startsWith('fs:')) error.code = tag.slice(3);
    throw error;
}

/** `JSON.parse`'s message for agent JSON the native parser rejected. */
export function jsonParseError(raw: string): string {
    try {
        JSON.parse(raw);
        return 'Unsupported JSON value';
    } catch (err) {
        return err instanceof Error ? err.message : String(err);
    }
}

/**
 * Module-level session-change listeners, keyed by dataDir.
 *
 * RalphSessionStore instances are constructed ad hoc at every call site, so
 * there is no single construction seam to inject a callback. The server
 * registers one listener per dataDir at startup (task-group registry sync);
 * every store instance and native run for that dataDir notifies it after a
 * successful session-record write. Listener errors are swallowed — registry sync must
 * never break session persistence.
 */
export const sessionChangeListeners = new Map<string, (record: RalphSessionRecord) => void>();

export function notifySessionChanged(dataDir: string, record: RalphSessionRecord): void {
    try {
        sessionChangeListeners.get(dataDir)?.(record);
    } catch {
        // Registry sync must never break session persistence.
    }
}
