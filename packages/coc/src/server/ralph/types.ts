/**
 * Compatibility barrel for Ralph session journal types.
 *
 * The portable record contracts live in ./portable;
 * CoC keeps this local path so existing server routes/tests can continue to
 * import the same module while filesystem and queue adapters remain here.
 */

export type {
    ParsedProgressSection,
    RalphExitSignal,
    RalphFinalCheckRecord,
    RalphFinalCheckStatus,
    RalphHumanAnswer,
    RalphHumanInput,
    RalphIterationRecord,
    RalphPendingInput,
    RalphLoopRecord,
    RalphSessionCompleteReason,
    RalphSessionPhase,
    RalphSessionRecord,
    RalphSubmitRecord,
    RalphSubmitStatus,
    RalphTerminalReason,
    RalphWorktreeMetadata,
} from './portable';
