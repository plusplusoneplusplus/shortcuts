/**
 * Error details the server adds to a Connect error's metadata, beside its
 * Connect code: a machine-readable error code (for example
 * CONVERSATION_NOT_IDLE or SESSION_ENDED) and, for sends, the HTTP status the
 * old REST route answered.
 */

import { Code, ConnectError } from '@connectrpc/connect';

/** Response header with the server's error code (e.g. CONVERSATION_NOT_IDLE). */
export const ERROR_CODE_HEADER = 'coc-error-code';

/** Response header with the HTTP status a send's old REST route answered (e.g. 410 for an ended session). */
export const HTTP_STATUS_HEADER = 'coc-http-status';

/** The server's error code on a Connect error, if it sent one. */
export function errorCodeOf(error: unknown): string | undefined {
    return error instanceof ConnectError ? error.metadata.get(ERROR_CODE_HEADER) ?? undefined : undefined;
}

const HTTP_OF_CODE: Partial<Record<Code, number>> = {
    [Code.InvalidArgument]: 400, [Code.NotFound]: 404, [Code.FailedPrecondition]: 409, [Code.Aborted]: 409,
    [Code.PermissionDenied]: 403, [Code.Unimplemented]: 501, [Code.Unavailable]: 503,
};

/**
 * The HTTP status a Connect error stands for: the status the server sent with
 * it, else the usual status for its Connect code (500 when none fits).
 * Undefined for anything that is not a Connect error.
 */
export function httpStatusOf(error: unknown): number | undefined {
    if (!(error instanceof ConnectError)) {return undefined;}
    return Number(error.metadata.get(HTTP_STATUS_HEADER)) || HTTP_OF_CODE[error.code] || 500;
}
