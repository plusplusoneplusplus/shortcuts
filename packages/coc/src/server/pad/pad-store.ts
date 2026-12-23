/**
 * Chat Pad store — one small key → value sticky note per chat process.
 *
 * One record per (workspace, process) in the `chat-pads` collection of the
 * SQLite `documents` table. A legacy
 * `<dataDir>/repos/<workspaceId>/chat-pads/<encoded processId>.json` file is
 * imported on first read and deleted.
 *
 * Writes are synchronous read-modify-write, so within one server process they
 * cannot interleave. Every successful write bumps `revision`; user saves carry
 * `expectedRevision` and are rejected as a conflict when it is stale.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { NativeDatabase } from '@plusplusoneplusplus/coc-native';
import { getRepoDataPath } from '../paths';
import { DocumentCollection } from '@plusplusoneplusplus/coc-native';

/** Legacy per-workspace pad directory, and the documents collection name. */
export const CHAT_PADS_DIR_NAME = 'chat-pads';
export const MAX_PAD_KEY_LENGTH = 64;
export const MAX_PAD_VALUE_LENGTH = 2000;
export const MAX_PAD_NOTE_LENGTH = 2000;

export type PadEditor = 'ai' | 'user';

export interface PadRow {
    id: string;
    key: string;
    value: string;
    updatedAt: string;
    updatedBy: PadEditor;
}

export interface ChatPad {
    rows: PadRow[];
    note: string;
    revision: number;
}

/** A row sent by the user; `id` matches an existing row when it was kept. */
export interface PadRowInput {
    id?: string;
    key: string;
    value: string;
}

export interface ReplacePadInput {
    rows: PadRowInput[];
    note: string;
    expectedRevision: number;
}

export type PadSetAction = 'added' | 'updated' | 'deleted' | 'unchanged';

export interface PadSetResult {
    pad: ChatPad;
    action: PadSetAction;
    /** The row as written; for `deleted`, the row that was removed. */
    row?: PadRow;
}

export type ReplacePadResult =
    | { ok: true; pad: ChatPad }
    | { ok: false; pad: ChatPad };

/** Thrown for input the pad rejects (too long, empty key, duplicate key). */
export class PadValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'PadValidationError';
    }
}

/** Loose key identity: case-insensitive, ignoring spaces, `_` and `-`. */
export function normalizePadKey(key: string): string {
    return key.toLowerCase().replace(/[\s_-]+/g, '');
}

export function emptyPad(): ChatPad {
    return { rows: [], note: '', revision: 0 };
}

function validateKey(raw: unknown): string {
    if (typeof raw !== 'string') throw new PadValidationError('key must be a string');
    const key = raw.trim();
    if (!normalizePadKey(key)) throw new PadValidationError('key must not be empty');
    if (key.length > MAX_PAD_KEY_LENGTH) {
        throw new PadValidationError(`key exceeds ${MAX_PAD_KEY_LENGTH} characters`);
    }
    return key;
}

function validateValue(raw: unknown): string {
    if (typeof raw !== 'string') throw new PadValidationError('value must be a string');
    if (raw.length > MAX_PAD_VALUE_LENGTH) {
        throw new PadValidationError(`value exceeds ${MAX_PAD_VALUE_LENGTH} characters`);
    }
    return raw;
}

function newRowId(): string {
    return crypto.randomBytes(6).toString('hex');
}

function normalizePad(parsed: Partial<ChatPad> | undefined): ChatPad {
    if (!parsed || typeof parsed !== 'object') return emptyPad();
    return {
        rows: Array.isArray(parsed.rows) ? parsed.rows : [],
        note: typeof parsed.note === 'string' ? parsed.note : '',
        revision: typeof parsed.revision === 'number' ? parsed.revision : 0,
    };
}

export class ChatPadStore {
    private readonly docs: DocumentCollection<ChatPad>;

    constructor(db: NativeDatabase, private readonly dataDir: string) {
        this.docs = new DocumentCollection(db, CHAT_PADS_DIR_NAME);
    }

    private legacyPadPath(workspaceId: string, processId: string): string {
        const name = encodeURIComponent(processId);
        if (!name || name === '.' || name === '..') throw new PadValidationError('invalid process id');
        return path.join(getRepoDataPath(this.dataDir, workspaceId, CHAT_PADS_DIR_NAME), `${name}.json`);
    }

    getPad(workspaceId: string, processId: string): ChatPad {
        const stored = this.docs.get(workspaceId, processId);
        if (stored) return normalizePad(stored);
        let legacy: string;
        try {
            legacy = this.legacyPadPath(workspaceId, processId);
        } catch {
            return emptyPad();
        }
        let parsed: Partial<ChatPad> | undefined;
        try {
            parsed = JSON.parse(fs.readFileSync(legacy, 'utf8')) as Partial<ChatPad>;
        } catch {
            return emptyPad();
        }
        const pad = normalizePad(parsed);
        this.docs.put(workspaceId, processId, pad);
        fs.rmSync(legacy, { force: true });
        return pad;
    }

    private write(workspaceId: string, processId: string, pad: ChatPad): void {
        this.legacyPadPath(workspaceId, processId);
        this.docs.put(workspaceId, processId, pad);
    }

    /**
     * Add, overwrite, or (with an empty value) delete one row by loose key.
     * Last write wins, including over rows the user edited. The label of an
     * existing row keeps the key text from its first write.
     */
    setValue(workspaceId: string, processId: string, rawKey: string, rawValue: string, editor: PadEditor = 'ai'): PadSetResult {
        const key = validateKey(rawKey);
        const value = validateValue(rawValue);
        const pad = this.getPad(workspaceId, processId);
        const norm = normalizePadKey(key);
        const index = pad.rows.findIndex(r => normalizePadKey(r.key) === norm);

        if (value === '') {
            if (index < 0) return { pad, action: 'unchanged' };
            const [removed] = pad.rows.splice(index, 1);
            const next = { ...pad, revision: pad.revision + 1 };
            this.write(workspaceId, processId, next);
            return { pad: next, action: 'deleted', row: removed };
        }

        const now = new Date().toISOString();
        let row: PadRow;
        let action: PadSetAction;
        if (index < 0) {
            row = { id: newRowId(), key, value, updatedAt: now, updatedBy: editor };
            pad.rows.push(row);
            action = 'added';
        } else {
            row = { ...pad.rows[index], value, updatedAt: now, updatedBy: editor };
            pad.rows[index] = row;
            action = 'updated';
        }
        const next = { ...pad, revision: pad.revision + 1 };
        this.write(workspaceId, processId, next);
        return { pad: next, action, row };
    }

    /** Replace the whole pad with the user's edit, guarded by `expectedRevision`. */
    replacePad(workspaceId: string, processId: string, input: ReplacePadInput): ReplacePadResult {
        if (!input || !Array.isArray(input.rows)) throw new PadValidationError('rows must be an array');
        if (typeof input.note !== 'string') throw new PadValidationError('note must be a string');
        if (input.note.length > MAX_PAD_NOTE_LENGTH) {
            throw new PadValidationError(`note exceeds ${MAX_PAD_NOTE_LENGTH} characters`);
        }
        if (typeof input.expectedRevision !== 'number') {
            throw new PadValidationError('expectedRevision must be a number');
        }

        const current = this.getPad(workspaceId, processId);
        if (input.expectedRevision !== current.revision) return { ok: false, pad: current };

        const byId = new Map(current.rows.map(r => [r.id, r]));
        const seen = new Set<string>();
        const now = new Date().toISOString();
        const rows: PadRow[] = input.rows.map(entry => {
            const key = validateKey(entry?.key);
            const value = validateValue(entry?.value);
            const norm = normalizePadKey(key);
            if (seen.has(norm)) throw new PadValidationError(`duplicate key: ${key}`);
            seen.add(norm);
            const prior = typeof entry.id === 'string' ? byId.get(entry.id) : undefined;
            if (prior && prior.key === key && prior.value === value) return prior;
            return { id: prior?.id ?? newRowId(), key, value, updatedAt: now, updatedBy: 'user' };
        });

        const next: ChatPad = { rows, note: input.note, revision: current.revision + 1 };
        this.write(workspaceId, processId, next);
        return { ok: true, pad: next };
    }

    /** Remove a chat's pad. Missing pads are fine. */
    deletePad(workspaceId: string, processId: string): void {
        this.docs.delete(workspaceId, processId);
        try {
            fs.rmSync(this.legacyPadPath(workspaceId, processId), { force: true });
        } catch {
            /* invalid id or already gone */
        }
    }
}
