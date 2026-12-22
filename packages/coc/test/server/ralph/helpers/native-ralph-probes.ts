/**
 * Probes for the Ralph parsers that now run inside coc-native's decisions.
 *
 * The signal, question-batch, stagnation and final-check parsers are internal
 * to the native module; each probe reads them back through the public decision
 * that runs them, so these tests keep checking the same behaviour. Their exact
 * error texts are covered by the native golden (rust/core/tests/ralph.rs).
 */

import {
    buildRalphIterationPrompt,
    decideRalphFinalCheckActions,
    decideRalphIterationActions,
    type FinalCheckResult,
    type ParsedProgressSection,
    type RalphExitSignal,
    type RalphHumanInput,
    type RalphInputRequest,
    type RalphProgressStagnationClassification,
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

/** The stagnation classification of a progress block and earlier journal sections. */
export function classifyRalphProgressStagnation(
    input: string | { progress: string; recentSections?: Pick<ParsedProgressSection, 'signal' | 'body'>[] },
): RalphProgressStagnationClassification {
    const progress = typeof input === 'string' ? input : input.progress;
    const sections = typeof input === 'string' ? undefined : input.recentSections;
    return decideRalphIterationActions({
        responseText: `RALPH_PROGRESS:\n${progress}`,
        taskId: 'probe',
        processId: 'probe',
        // Iteration 0 never matches the current iteration, so no signal is recovered.
        recentProgressSections: sections?.map(section => ({ ...section, iteration: 0 })),
    }).progressClassification;
}

/** The parsed RALPH_FINAL_CHECK_RESULT of a checker response. */
export function parseFinalCheckResult(response: string): FinalCheckResult {
    return decideRalphFinalCheckActions({
        responseText: response,
        taskId: 'probe',
        processId: 'probe',
        checkIndex: 1,
        loopIndex: 1,
        sourceIteration: 1,
        maxGapFixLoops: 1,
    }).result;
}

/** The `<human_answers>` block the resuming iteration prompt carries. */
export function formatHumanAnswersBlock(input: RalphHumanInput): string {
    const prompt = buildRalphIterationPrompt({ humanInput: input });
    return prompt.slice(prompt.indexOf('<human_answers>'), prompt.indexOf('</human_answers>') + '</human_answers>'.length);
}
