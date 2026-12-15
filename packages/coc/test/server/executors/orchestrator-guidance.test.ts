import { describe, it, expect } from 'vitest';
import { ORCHESTRATOR_GUIDANCE } from '../../../src/server/executors/orchestrator-profile';

describe('ORCHESTRATOR_GUIDANCE: project instructions vs task queues', () => {
    it('keeps project instructions for lasting rules every thread needs', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Project instructions are only for lasting rules every thread needs');
        expect(ORCHESTRATOR_GUIDANCE).toContain('Do not put task queues, item specs or progress there.');
    });

    it('puts queues in a project file the orchestrator keeps current and trims', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Keep those in a project file');
        expect(ORCHESTRATOR_GUIDANCE).toContain('keep it up to date and trim items as they finish');
    });

    it('gives each thread only its own item', () => {
        expect(ORCHESTRATOR_GUIDANCE).toContain('Give each thread only its own item in its brief');
    });
});
