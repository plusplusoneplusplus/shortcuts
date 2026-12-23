/**
 * The decision API's rules, natively (`rust/core/src/decisions`): which
 * requests are accepted, the prompt a model gets, and what its text answers.
 * coc calls the model.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

// The question and answer types of the decision API contract, as
// `@plusplusoneplusplus/coc-shared/coc` declares them. Repeated here because
// coc-shared is built after this package, so importing it breaks a clean build.
type DecisionJsonValue = string | number | boolean | null | DecisionJsonValue[] | { [key: string]: DecisionJsonValue };

type DecisionBackendName = 'copilot' | 'typesafe';

interface NoulDecisionQuestion {
    type: 'noul';
    instructions: DecisionJsonValue;
    criteria?: { true?: DecisionJsonValue; false?: DecisionJsonValue };
}

interface ChoiceDecisionQuestion {
    type: 'choice';
    instructions: DecisionJsonValue;
    criteria: Record<string, DecisionJsonValue | null>;
}

interface ScoreDecisionQuestion {
    type: 'score';
    instructions: DecisionJsonValue;
    criteria: DecisionJsonValue[];
}

type DecisionAnswer =
    | { type: 'noul'; value: number; confidence: number }
    | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence: number }
    | { type: 'score'; score: number; legend: Record<string, DecisionJsonValue>; probabilities: Record<string, number>; confidence: number };

/** The slice of the addon this capability needs. */
export interface NativeDecisionsAddon {
    decisionRun: typeof Bindings.decisionRun;
}

/** Required capability; a missing or stale addon is a hard error. */
export function loadNativeDecisions(): NativeDecisionsAddon {
    const addon = loadNativeAddon() as unknown as NativeDecisionsAddon | null;
    if (typeof addon?.decisionRun === 'function') return addon;
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the decisions capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

function run<T>(op: { op: string } & Record<string, unknown>): T {
    return JSON.parse(loadNativeDecisions().decisionRun(JSON.stringify(op))) as T;
}

export type ValidatedDecisionQuestion =
    | (NoulDecisionQuestion & { id: string })
    | (ChoiceDecisionQuestion & { id: string; options: string[] })
    | (ScoreDecisionQuestion & { id: string });

/** A request that passed {@link checkDecisionRequest}. Questions keep request order. */
export interface ValidatedDecisionRequest {
    backend: DecisionBackendName;
    state: unknown;
    questions: ValidatedDecisionQuestion[];
}

/** What JSON cannot carry and `JSON.stringify` would change or refuse, such as NaN, a Date or a cycle. */
function notJson(value: unknown, path: string, seen: object[] = []): string | undefined {
    if (typeof value === 'number') return Number.isFinite(value) ? undefined : `${path} must be a finite number`;
    if (value === undefined || value === null || typeof value === 'string' || typeof value === 'boolean') return undefined;
    if (typeof value !== 'object') return `${path} is not JSON-serializable (${typeof value})`;
    if (seen.includes(value)) return `${path} contains a circular reference`;
    const proto = Object.getPrototypeOf(value) as unknown;
    if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) return `${path} must be a plain JSON object`;
    // Rust refuses anything nested this deep.
    if (seen.length > 100) return undefined;
    for (const [key, item] of Object.entries(value)) {
        const problem = notJson(item, Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`, [...seen, value]);
        if (problem) return problem;
    }
    return undefined;
}

/** The accepted request, or every problem found (at most 20). */
export function checkDecisionRequest(body: unknown): { request: ValidatedDecisionRequest } | { errors: string[] } {
    const problem = notJson(body, 'request');
    return problem ? { errors: [problem] } : run({ op: 'validate', body });
}

export type ParsedDecisionOutput =
    | { ok: true; answers: Record<string, DecisionAnswer> }
    | { ok: false; errors: string[] };

/** What the model's text answers, or the errors to send back for a repair. */
export function parseDecisionOutput(text: string, request: ValidatedDecisionRequest): ParsedDecisionOutput {
    const parsed = run<{ answers?: Record<string, DecisionAnswer>; errors?: string[]; notJson?: string }>({ op: 'parseOutput', text, request });
    if (parsed.answers) return { ok: true, answers: parsed.answers };
    if (parsed.notJson === undefined) return { ok: false, errors: parsed.errors ?? [] };
    // JavaScript's own message says where the text stops being JSON.
    let reason = 'unreadable';
    try { JSON.parse(parsed.notJson); } catch (error) { reason = (error as Error).message; }
    return { ok: false, errors: [`output is not valid JSON: ${reason}`] };
}

/** 1 for a certain answer, 0 for an even spread. */
export function decisionConfidence(odds: number[]): number {
    return run({ op: 'confidence', odds });
}

export function buildDecisionPrompt(request: ValidatedDecisionRequest): string {
    return run({ op: 'prompt', request });
}

/** The single repair prompt sent after an invalid first response. */
export function buildDecisionRepairPrompt(request: ValidatedDecisionRequest, invalid: string, errors: string[]): string {
    return run({ op: 'repairPrompt', request, invalid, errors });
}

/** The exact JSON shape the model must return for this request. */
export function decisionExpectedShape(request: ValidatedDecisionRequest): Record<string, unknown> {
    return run({ op: 'expectedShape', request });
}
