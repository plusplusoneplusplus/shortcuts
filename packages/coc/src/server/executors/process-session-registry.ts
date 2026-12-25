import type { TimelineItem, ToolCallApprovalOutcome } from '@plusplusoneplusplus/forge';
import type {
    AskUserAnswerInput,
    AskUserAnswerValue,
    AskUserApprovalDecision,
    AskUserApprovalRequest,
} from '../llm-tools/ask-user-tool';

export interface StreamingTurnState {
    outputBuffer: string;
    timelineBuffer: TimelineItem[];
    throttleState: { chunksSinceLastFlush: number; lastFlushTime: number };
    turnFinalized: boolean;
    steeringClosed?: boolean;
    pendingSteering: Set<Promise<unknown>>;
    pendingSteeringMarkers: Set<TimelineItem>;
    /** Approval-gate outcomes for this turn's tool calls, keyed by toolCallId. */
    toolApprovalOutcomes: Map<string, ToolCallApprovalOutcome>;
}

export interface TurnWriteState {
    chain: Promise<void>;
}

export interface InteractiveAskUserHandles {
    /**
     * Pose a dangerous-command approval prompt on the same channel and wait.
     * Optional because a handle set built before the guard existed (and every
     * test that constructs one) has no reason to supply it; the guard treats a
     * missing approval channel as a denial.
     */
    askApproval?: (request: AskUserApprovalRequest) => Promise<AskUserApprovalDecision>;
    answerQuestion: (questionId: string, answer: AskUserAnswerValue) => boolean;
    skipQuestion: (questionId: string) => boolean;
    answerQuestions: (responses: AskUserAnswerInput[]) => boolean;
    cancelAll: () => void;
    hasPending: () => boolean;
    /**
     * Whether the running turn offers the `ask_user` tool (and so its `close`
     * action). A message steered into the turn lists the open posted
     * questions only when it does.
     */
    offersAskUser?: boolean;
}

export interface InteractiveAskUserState {
    handles?: InteractiveAskUserHandles;
}

export interface SuggestionState {
    pendingSuggestions?: string[];
}

interface ProcessSessionEntry {
    streaming: StreamingTurnState;
    askUser: InteractiveAskUserState;
    suggestions: SuggestionState;
}

function createStreamingTurnState(): StreamingTurnState {
    return {
        outputBuffer: '',
        timelineBuffer: [],
        throttleState: { chunksSinceLastFlush: 0, lastFlushTime: 0 },
        turnFinalized: false,
        pendingSteering: new Set(),
        pendingSteeringMarkers: new Set(),
        toolApprovalOutcomes: new Map(),
    };
}

function createEntry(): ProcessSessionEntry {
    return {
        streaming: createStreamingTurnState(),
        askUser: {},
        suggestions: {},
    };
}

export class ProcessSessionRegistry {
    private readonly entries = new Map<string, ProcessSessionEntry>();
    /** Outlives a turn's entry, whose last writes may still be under way. */
    private readonly writes = new Map<string, TurnWriteState>();

    has(processId: string): boolean {
        return this.entries.has(processId);
    }

    getStreaming(processId: string): StreamingTurnState {
        return this.getOrCreateEntry(processId).streaming;
    }

    getStreamingIfPresent(processId: string): StreamingTurnState | undefined {
        return this.entries.get(processId)?.streaming;
    }

    resetStreaming(processId: string): void {
        const entry = this.getOrCreateEntry(processId);
        entry.streaming = createStreamingTurnState();
        entry.suggestions.pendingSuggestions = undefined;
    }

    getTurnWrite(processId: string): TurnWriteState {
        let writes = this.writes.get(processId);
        if (!writes) {
            writes = { chain: Promise.resolve() };
            this.writes.set(processId, writes);
        }
        return writes;
    }

    getPendingSuggestions(processId: string): string[] | undefined {
        return this.entries.get(processId)?.suggestions.pendingSuggestions;
    }

    setPendingSuggestions(processId: string, suggestions: string[]): void {
        this.getOrCreateEntry(processId).suggestions.pendingSuggestions = suggestions;
    }

    setAskUserHandles(processId: string, handles: InteractiveAskUserHandles): void {
        this.getOrCreateEntry(processId).askUser.handles = handles;
    }

    getAskUserHandles(processId: string): InteractiveAskUserHandles | undefined {
        return this.entries.get(processId)?.askUser.handles;
    }

    clearAskUserHandles(processId: string): void {
        const entry = this.entries.get(processId);
        if (entry) entry.askUser.handles = undefined;
    }

    cancelAskUserHandles(processId: string): void {
        this.getAskUserHandles(processId)?.cancelAll();
        this.clearAskUserHandles(processId);
    }

    /** Drops the turn's state at once; settles when the turn's last write is done. */
    async cleanupTurn(processId: string): Promise<void> {
        this.entries.delete(processId);
        const writes = this.writes.get(processId);
        const last = writes?.chain;
        await last;
        // Later writes still have to wait for the ones under way.
        if (writes?.chain === last && !this.entries.has(processId)) this.writes.delete(processId);
    }

    private getOrCreateEntry(processId: string): ProcessSessionEntry {
        let entry = this.entries.get(processId);
        if (!entry) {
            entry = createEntry();
            this.entries.set(processId, entry);
        }
        return entry;
    }
}
