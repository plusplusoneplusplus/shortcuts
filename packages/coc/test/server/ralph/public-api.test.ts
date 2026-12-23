import { describe, expect, it } from 'vitest';
import { parseRalphSignal } from './helpers/native-ralph-probes';

describe('parseRalphSignal', () => {
    it('detects adjacent duplicate Ralph signals without accepting arbitrary suffixes', () => {
        expect(parseRalphSignal('RALPH_COMPLETERALPH_COMPLETE').signal).toBe('RALPH_COMPLETE');
        expect(parseRalphSignal('RALPH_NEXTRALPH_NEXT').signal).toBe('RALPH_NEXT');
        expect(parseRalphSignal('RALPH_NEXTRALPH_COMPLETE').signal).toBe('RALPH_COMPLETE');
        expect(parseRalphSignal('RALPH_COMPLETERALPH_COMPLETED').signal).toBe('NONE');
        expect(parseRalphSignal('RALPH_COMPLETED').signal).toBe('NONE');
        expect(parseRalphSignal('prefixRALPH_COMPLETE').signal).toBe('NONE');
    });

    it('stops progress extraction before adjacent duplicate Ralph signals', () => {
        expect(parseRalphSignal('RALPH_PROGRESS:\nDone\nRALPH_COMPLETERALPH_COMPLETE')).toEqual({
            signal: 'RALPH_COMPLETE',
            progress: 'Done',
        });
    });
});
