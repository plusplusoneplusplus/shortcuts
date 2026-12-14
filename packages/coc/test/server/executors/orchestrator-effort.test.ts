import { describe, it, expect } from 'vitest';
import { capOrchestratorReasoningEffort } from '../../../src/server/executors/orchestrator-profile';

describe('capOrchestratorReasoningEffort', () => {
    it.each(['high', 'xhigh', 'max'])('brings %s down to medium', effort => {
        expect(capOrchestratorReasoningEffort(effort)).toBe('medium');
    });

    it.each(['low', 'medium', 'minimal'])('keeps %s', effort => {
        expect(capOrchestratorReasoningEffort(effort)).toBe(effort);
    });

    it('keeps no pick as no pick, so models without effort levels still work', () => {
        expect(capOrchestratorReasoningEffort(undefined)).toBeUndefined();
    });
});
