/**
 * Classifies errors from a provider's JSON-RPC stream (broken pipe, reset,
 * disposed connection) so callers can drop the client instead of reusing it.
 */

import { isAgentConnectionDisposed, isAgentStreamDestroyed } from '@plusplusoneplusplus/coc-native';

/**
 * Returns true when an error message indicates the underlying JSON-RPC stream
 * has been destroyed (broken pipe, reset, etc.). Decided natively.
 */
export function isStreamDestroyedError(errorMessage: string): boolean {
    return isAgentStreamDestroyed(errorMessage);
}

/**
 * Returns true when an error indicates a disposed/closed JSON-RPC connection.
 */
export function isConnectionDisposedError(error: unknown): boolean {
    if (error instanceof Error) {
        if (isAgentConnectionDisposed(error.message)) return true;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ('code' in error && (error as any).code === 2) return true;
    }
    return false;
}
