/**
 * The opt-in Git worktree request that execution launches accept under the
 * `worktree` body key. Only its shape is checked here; whether the server
 * supports worktrees and whether `baseRef` resolves is up to the worktree
 * service.
 */

import type { WorktreeExecutionRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { parseWorktreeRequest } from '@plusplusoneplusplus/coc-native';

export type { WorktreeExecutionRequest };

/** Result of parsing a raw `worktree` body field. */
export type ParseWorktreeRequestResult =
    /** Valid: `value` is the request, or `undefined` when opted out / omitted. */
    | { ok: true; value: WorktreeExecutionRequest | undefined }
    /** Malformed: `error` is a client-facing 400 message. */
    | { ok: false; error: string };

/** Parse and validate the raw `worktree` field from an execution launch body. */
export function parseWorktreeExecutionRequest(raw: unknown): ParseWorktreeRequestResult {
    const { value, error } = parseWorktreeRequest(raw);
    return error === undefined ? { ok: true, value } : { ok: false, error };
}
