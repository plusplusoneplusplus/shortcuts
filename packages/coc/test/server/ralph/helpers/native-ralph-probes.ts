/**
 * Probes for the Ralph parsers that now run inside coc-native's decisions.
 *
 * The signal and question-batch parsers are internal to the native module; each
 * probe reads them back through the public decision that runs them, so these
 * tests keep checking the same behaviour. Their exact error texts are covered by the native golden (rust/core/tests/ralph.rs).
 */

import {
    decideRalphIterationActions,
    type RalphExitSignal,
    type RalphInputRequest,
} from '@plusplusoneplusplus/coc-native';

/** The inline loop signal and the trimmed RALPH_PROGRESS block (no question block in `response`). */
export function parseRalphSignal(response: string): { signal: RalphExitSignal; progress: string } {
    const decision = decideRalphIterationActions({ responseText: response, taskId: 'probe', processId: 'probe' });
    return { signal: decision.signal, progress: decision.progress };
}

/** The validated question batch, or undefined when it is absent or invalid. */
export function parseNeedsInputRequest(response: string): RalphInputRequest | undefined {
    return decideRalphIterationActions({ responseText: response, taskId: 'probe', processId: 'probe' }).inputRequest;
}
