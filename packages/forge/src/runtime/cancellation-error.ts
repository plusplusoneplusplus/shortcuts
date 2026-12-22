/**
 * forge's cancellation error. A task executor that throws it tells the
 * `QueueExecutor` the task was cancelled rather than failed.
 */

import { CancellationError as RuntimeCancellationError } from '@plusplusoneplusplus/coc-core/runtime/cancellation';

/**
 * Error thrown when an operation is cancelled.
 * Re-exported from runtime for backward compatibility.
 */
export class CancellationError extends RuntimeCancellationError {
    constructor(message = 'Operation cancelled') {
        super(message);
        // Keep 'CancellationError' name for backward compatibility
        this.name = 'CancellationError';
    }
}
