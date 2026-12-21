/**
 * Worktree execution request parsing and validation.
 *
 * Shared by every execution launch surface that accepts an opt-in Git worktree
 * request under the `worktree` body key (Work Item execute, Ralph direct
 * launch, Ralph start). This module only validates the request *shape*; whether
 * the target server actually supports worktree execution (feature flag) and
 * whether `baseRef` resolves against Git are enforced later by the worktree
 * service, not here.
 *
 * Contract:
 *   - `worktree` absent/null -> no request (existing behavior preserved).
 *   - `worktree: { enabled: false }` -> treated as opted-out (no request).
 *   - `worktree: { enabled: true, baseRef? }` -> a request; `baseRef` optional.
 *   - anything else malformed -> an error (handlers return HTTP 400).
 */

import type { WorktreeExecutionRequest } from '@plusplusoneplusplus/coc-shared/coc';
import { sandboxBaseRefError as baseRefError } from '@plusplusoneplusplus/coc-native';

export type { WorktreeExecutionRequest };

/** Result of parsing a raw `worktree` body field. */
export type ParseWorktreeRequestResult =
    /** Valid: `value` is the request, or `undefined` when opted out / omitted. */
    | { ok: true; value: WorktreeExecutionRequest | undefined }
    /** Malformed: `error` is a client-facing 400 message. */
    | { ok: false; error: string };

/**
 * Parse and validate the raw `worktree` field from an execution launch body.
 */
export function parseWorktreeExecutionRequest(raw: unknown): ParseWorktreeRequestResult {
    if (raw === undefined || raw === null) {
        return { ok: true, value: undefined };
    }
    if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: 'worktree must be an object' };
    }

    const obj = raw as Record<string, unknown>;

    if (obj.enabled === false) {
        // Explicitly opted out - behave exactly as if omitted.
        return { ok: true, value: undefined };
    }
    if (obj.enabled !== true) {
        return { ok: false, error: 'worktree.enabled must be a boolean' };
    }

    // enabled === true: optional baseRef.
    if (obj.baseRef === undefined || obj.baseRef === null) {
        return { ok: true, value: { enabled: true } };
    }
    if (typeof obj.baseRef !== 'string') {
        return { ok: false, error: 'worktree.baseRef must be a string' };
    }

    const trimmed = obj.baseRef.trim();
    if (trimmed.length === 0) {
        // Empty base ref means "use current HEAD" - same as omitting it.
        return { ok: true, value: { enabled: true } };
    }

    const refError = baseRefError(trimmed);
    if (refError) {
        return { ok: false, error: `worktree.${refError}` };
    }

    return { ok: true, value: { enabled: true, baseRef: trimmed } };
}
