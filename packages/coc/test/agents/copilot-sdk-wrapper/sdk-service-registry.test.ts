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

    it('starts empty', () => {
        expect(registry.size).toBe(0);
        expect(registry.getProviderNames()).toEqual([]);
    });

    it('registers and retrieves a provider', () => {
        const mock = makeMockProvider('a');
        registry.register('a', mock);
        expect(registry.get('a')).toBe(mock);
        expect(registry.has('a')).toBe(true);
    });

    it('returns undefined for unknown provider', () => {
        expect(registry.get('unknown')).toBeUndefined();
    });

    it('getOrThrow returns provider when registered', () => {
        const mock = makeMockProvider('b');
        registry.register('b', mock);
        expect(registry.getOrThrow('b')).toBe(mock);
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

    it('unregister removes a provider', () => {
        registry.register('c', makeMockProvider('c'));
        expect(registry.has('c')).toBe(true);
        registry.unregister('c');
        expect(registry.has('c')).toBe(false);
        expect(registry.get('c')).toBeUndefined();
    });

    it('unregister is a no-op when provider does not exist', () => {
        expect(() => registry.unregister('nonexistent')).not.toThrow();
    });

    it('overwrite: re-registering same name replaces provider', () => {
        const first = makeMockProvider('first');
        const second = makeMockProvider('second');
        registry.register('slot', first);
        registry.register('slot', second);
        expect(registry.get('slot')).toBe(second);
        expect(registry.size).toBe(1);
    });

    it('getProviderNames returns all registered names', () => {
        registry.register('x', makeMockProvider('x'));
        registry.register('y', makeMockProvider('y'));
        const names = registry.getProviderNames();
        expect(names).toContain('x');
        expect(names).toContain('y');
        expect(names).toHaveLength(2);
    });

    it('size tracks provider count correctly', () => {
        expect(registry.size).toBe(0);
        registry.register('one', makeMockProvider('one'));
        expect(registry.size).toBe(1);
        registry.register('two', makeMockProvider('two'));
        expect(registry.size).toBe(2);
        registry.unregister('one');
        expect(registry.size).toBe(1);
    });

    it('multiple independent registries do not share state', () => {
        const r1 = new SDKServiceRegistry();
        const r2 = new SDKServiceRegistry();
        r1.register('shared', makeMockProvider('r1'));
        expect(r2.has('shared')).toBe(false);
    });
});
