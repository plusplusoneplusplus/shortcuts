/**
 * Read-only reader for the native GitHub Copilot CLI per-session state log.
 *
 * Each native session keeps a rich event log at
 * `~/.copilot/session-state/<sessionId>/events.jsonl` — a newline-delimited
 * stream of `{ type, id, parentId, timestamp, data }` records covering user and
 * assistant messages, tool calls + results, model reasoning, images, and
 * errors. `coc-native` streams and reconstructs it into ordered
 * {@link ReconstructedConversationTurn}s on a libuv worker, so a large log
 * never blocks the server.
 *
 * This data is external and owned by the Copilot CLI: it is only read, never
 * written. Missing or malformed input yields `null` so the caller can fall
 * back to the flat `session-store.db`.
 */

import * as os from 'os';
import * as path from 'path';
import { readCopilotSessionState } from '@plusplusoneplusplus/coc-native';
import type { ReconstructedConversationTurn } from './types';

/** Default location of the native per-session state directory for the server user. */
export function getDefaultNativeSessionStateDir(): string {
    return path.join(os.homedir(), '.copilot', 'session-state');
}

export interface ParseNativeSessionStateOptions {
    /** Override of the `session-state` base directory (tests use synthetic fixtures). */
    sessionStateDir?: string;
}

/**
 * Reconstruct a native session's `events.jsonl` into ordered conversation turns.
 *
 * Resolves `null` when the id is unsafe or the log is missing, unreadable, or
 * yields no usable turns — the caller then falls back to `session-store.db`.
 */
export function parseNativeSessionState(
    sessionId: string,
    options: ParseNativeSessionStateOptions = {},
): Promise<ReconstructedConversationTurn[] | null> {
    return readCopilotSessionState<ReconstructedConversationTurn>(
        options.sessionStateDir ?? getDefaultNativeSessionStateDir(),
        sessionId,
    );
}
