/**
 * Required runtime rules, independent of configurable admin/repository prompts.
 *
 * Sent in the system message of every Sentinel turn (and inlined into delegated
 * reviews for non-Sentinel parents), so it is the single home of the shared
 * To-do status rules: the dispatcher directive and the ledger guidance, which
 * only ever reach Sentinel turns alongside this block, do not repeat them.
 */
export { SENTINEL_JOB_REVIEW_PREFIX, SENTINEL_COMPLETION_GUIDANCE, SENTINEL_DESIGN_ONLY_COMPLETION_GUIDANCE, SENTINEL_SHALLOW_RESULT_CHECK_GUIDANCE, SENTINEL_JOB_REVIEW_INSTRUCTIONS } from './generated-reference-types';
