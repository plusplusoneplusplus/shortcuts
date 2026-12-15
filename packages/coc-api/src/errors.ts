/**
 * Error details the server adds to a Connect error's metadata, beside its
 * Connect code: a machine-readable error code (for example
 * CONVERSATION_NOT_IDLE or SESSION_ENDED) and, for sends, the HTTP status the
 * old REST route answered.
 */

import { ConnectError } from '@connectrpc/connect';

/** Response header with the server's error code (e.g. CONVERSATION_NOT_IDLE). */
export const ERROR_CODE_HEADER = 'coc-error-code';

/** Response header with the HTTP status a send's old REST route answered (e.g. 410 for an ended session). */
export const HTTP_STATUS_HEADER = 'coc-http-status';

/** The server's error code on a Connect error, if it sent one. */
export function errorCodeOf(error: unknown): string | undefined {
    return error instanceof ConnectError ? error.metadata.get(ERROR_CODE_HEADER) ?? undefined : undefined;
}
