/**
 * Tests for Copilot context-tier resolution helpers.
 *
 * Long-context support is derived strictly from tiered billing metadata
 * (camelCase SDK shape or snake_case runtime shape) — never from model names
 * or max_context_window_tokens.
 */

import { describe, it, expect } from 'vitest';
import {
    getCopilotContextTierForModel,
    getCopilotLongContextPromptLimit,
} from '@plusplusoneplusplus/coc-native';
import type { ModelInfo } from '@plusplusoneplusplus/coc-shared/models/model-info';

function makeModel(billing?: unknown): ModelInfo {
    return {
        id: 'test-model',
        name: 'Test Model',
        capabilities: {
            supports: { vision: false, reasoningEffort: false },
            limits: { max_context_window_tokens: 128_000 },
        },
        ...(billing !== undefined ? { billing: billing as ModelInfo['billing'] } : {}),
    };
}

describe('getCopilotLongContextPromptLimit', () => {
    it('returns contextMax for camelCase metadata (billing.tokenPrices.longContext.contextMax)', () => {
        const model = makeModel({ tokenPrices: { longContext: { contextMax: 1_000_000 } } });
        expect(getCopilotLongContextPromptLimit(model)).toBe(1_000_000);
    });

    it('returns undefined for an undefined model', () => {
        expect(getCopilotLongContextPromptLimit(undefined)).toBeUndefined();
    });

    it('does not infer support from max_context_window_tokens alone', () => {
        const model: ModelInfo = {
            id: 'big-window',
            name: 'Big Window',
            capabilities: {
                supports: { vision: false, reasoningEffort: false },
                limits: { max_context_window_tokens: 1_000_000 },
            },
        };
        expect(getCopilotLongContextPromptLimit(model)).toBeUndefined();
    });
});

describe('getCopilotContextTierForModel', () => {
    it('returns "long_context" for a model with camelCase long-context metadata', () => {
        const model = makeModel({ tokenPrices: { longContext: { contextMax: 1_000_000 } } });
        expect(getCopilotContextTierForModel(model)).toBe('long_context');
    });
});
