import { Code, ConnectError } from '@connectrpc/connect';
import { APIError } from '../errors';

/** Maps an HTTP-style error status to the Connect code the RPC services use. */
export function connectCodeForStatus(status: number): Code {
    return status === 404 ? Code.NotFound
        : status === 400 ? Code.InvalidArgument
            : status === 403 ? Code.PermissionDenied
                : status === 409 ? Code.FailedPrecondition
                    : status === 429 ? Code.ResourceExhausted
                    : status === 501 ? Code.Unimplemented
                        : status === 502 || status === 503 ? Code.Unavailable : Code.Internal;
}

/**
 * An op's error as a ConnectError: an {@link APIError} keeps its message with
 * the code for its status; anything else becomes Internal.
 */
export function toConnectError(error: unknown): ConnectError {
    if (error instanceof ConnectError) {return error;}
    if (error instanceof APIError) {return new ConnectError(error.message, connectCodeForStatus(error.statusCode));}
    return new ConnectError(error instanceof Error ? error.message : String(error), Code.Internal);
}
