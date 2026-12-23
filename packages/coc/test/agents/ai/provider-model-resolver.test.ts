import { describe, expect, it } from 'vitest';
import { resolveModelForProvider } from '@plusplusoneplusplus/coc-native';

describe('resolveModelForProvider', () => {
    it('drops Claude models for Codex', () => {
        expect(resolveModelForProvider('codex', 'claude-opus-4.8')).toEqual({
            coerced: true,
            requestedModel: 'claude-opus-4.8',
        });
    });
});
