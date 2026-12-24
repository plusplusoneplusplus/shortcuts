/**
 * Chat Pads: one small key and value note per chat, in the process database
 * (`rust/core/src/store/chat_pads.rs`, which holds the rules).
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';
import { observed } from './observe';
import { type NativeDatabase, nativeDatabaseHandle, withSqliteError } from './sqlite';

/** The exact addon slice this capability requires. */
export interface NativeChatPadsAddon {
    NativeChatPads: typeof Bindings.NativeChatPads;
}

let cached: NativeChatPadsAddon | undefined;

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeChatPads(): NativeChatPadsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon() as Record<string, unknown> | null;
    if (typeof addon?.NativeChatPads === 'function') {
        return (cached = addon as unknown as NativeChatPadsAddon);
    }
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the chat pads capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** The pads' collection in the `documents` table. */
export const CHAT_PADS_DIR_NAME = 'chat-pads';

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

export interface ReplacePadInput {
    /** `id` matches an existing row when it was kept. */
    rows: { id?: string; key: string; value: string }[];
    note: string;
    expectedRevision: number;
}

export interface PadSetResult {
    pad: ChatPad;
    action: 'added' | 'updated' | 'deleted' | 'unchanged';
    /** The row as written; for `deleted`, the row that was removed. */
    row?: PadRow;
}

/** Thrown for input the pad rejects (too long, empty key, duplicate key). */
export class PadValidationError extends Error {
    override readonly name = 'PadValidationError';
}

function read<T extends object>(work: () => string): T {
    const answer = JSON.parse(withSqliteError(work)) as T | { invalid: string };
    if ('invalid' in answer) throw new PadValidationError(answer.invalid);
    return answer;
}

export class ChatPadStore {
    private readonly native: Bindings.NativeChatPads;

    constructor(db: NativeDatabase, dataDir: string) {
        const handle = nativeDatabaseHandle(db);
        this.native = observed(withSqliteError(() => new (loadNativeChatPads().NativeChatPads)(handle, dataDir)), 'chatPads');
    }

    getPad(workspaceId: string, processId: string): ChatPad {
        return read(() => this.native.get(workspaceId, processId));
    }

    /** Add, overwrite, or (with an empty value) delete one row by loose key; the last write wins. */
    setValue(workspaceId: string, processId: string, key: string, value: string, editor: PadEditor = 'ai'): PadSetResult {
        return read(() => this.native.setValue(workspaceId, processId, key, value, editor));
    }

    /** Replace the whole pad with the user's edit; not `ok`, with the current pad, when `expectedRevision` is stale. */
    replacePad(workspaceId: string, processId: string, input: ReplacePadInput): { ok: boolean; pad: ChatPad } {
        return read(() => this.native.replace(workspaceId, processId, JSON.stringify(input)));
    }

    /** Remove a chat's pad. Missing pads are fine. */
    deletePad(workspaceId: string, processId: string): void {
        withSqliteError(() => this.native.delete(workspaceId, processId));
    }
}
