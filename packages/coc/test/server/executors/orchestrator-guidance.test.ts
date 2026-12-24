import { describe, it, expect } from 'vitest';
import { orchestratorGuidance } from '../../../src/server/executors/orchestrator-profile';

const ORCHESTRATOR_GUIDANCE = orchestratorGuidance();

describe('ORCHESTRATOR_GUIDANCE: interactive choices and approvals', () => {
    it('requires explicit recovery approval without expanding authority or over-confirming routine work', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('replace a missing thread or sandbox, change its destination');
        expect(ORCHESTRATOR_GUIDANCE).toContain('do not act until the user affirmatively chooses it');
        expect(ORCHESTRATOR_GUIDANCE).toContain('If `ask_user` is unavailable, post a `request_decision` card');
        expect(ORCHESTRATOR_GUIDANCE).toContain('never downgrade to a plain-text yes/no or treat silence or a recommendation as approval');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not infer approval for extra authority (such as enabling auto-fix)');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not ask for confirmation for routine reversible work the user already requested or authorized');
        expect(ORCHESTRATOR_GUIDANCE).toContain('do not turn ordinary status or informational text into questions');
    });
});
