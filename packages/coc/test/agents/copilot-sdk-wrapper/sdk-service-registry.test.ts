/**
 * Tests for SDKServiceRegistry and ISDKService interface.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
    SDKServiceRegistry,
} from '../../../src/agents';
import type { ISDKService } from '../../../src/agents';
import { createMockSDKService } from '../../../src/agents/testing';

// ---------------------------------------------------------------------------
// Shared factory wrapper with parameterized id
// ---------------------------------------------------------------------------
function makeMockProvider(id = 'mock'): ISDKService {
    return createMockSDKService({
        listModelsResult: [{ id, name: `Model ${id}` }],
        overrides: {
            hasActiveSession: () => false,
            transform: (async (input: string) => {
                return { success: true, text: `transformed: ${input}` };
            }) as ISDKService['transform'],
            forkSession: async (sid: string) => `${sid}-fork`,
        },
    }).service;
}

// ---------------------------------------------------------------------------
// SDKServiceRegistry unit tests
// ---------------------------------------------------------------------------

describe('SDKServiceRegistry', () => {
    let registry: SDKServiceRegistry;

    beforeEach(() => {
        registry = new SDKServiceRegistry();
    });

    it('getOrThrow throws for unknown provider', () => {
        expect(() => registry.getOrThrow('missing')).toThrow("SDK service provider 'missing' is not registered");
    });

    it('getOrThrow error message lists registered providers', () => {
        registry.register('alpha', makeMockProvider('alpha'));
        registry.register('beta', makeMockProvider('beta'));
        expect(() => registry.getOrThrow('gamma')).toThrow('alpha');
        expect(() => registry.getOrThrow('gamma')).toThrow('beta');
    });

    it('overwrite: re-registering same name replaces provider', () => {
        const first = makeMockProvider('first');
        const second = makeMockProvider('second');
        registry.register('slot', first);
        registry.register('slot', second);
        expect(registry.get('slot')).toBe(second);
        expect(registry.size).toBe(1);
    });
});
