/**
 * Tests for model context-window lookup and fetching models from an SDK client.
 */

import { describe, it, expect, vi } from 'vitest';
import {
    ModelDefinition,
    AIModel,
    getAllModels,
    getModelContextWindow,
    IModelListClient,
    fetchModelsFromClient,
} from '../../../src/agents';

describe('Model Registry', () => {
    // ========================================================================
    // Context Window Sizes
    // ========================================================================

    describe('getModelContextWindow()', () => {
        it('returns known context window for gpt-5.4', () => {
            // GPT-5.x Codex family reports 272k (Codex models_cache.json
            // context_window field); see model-registry gpt-5.4 entry.
            expect(getModelContextWindow('gpt-5.4')).toBe(272_000);
        });

        it('returns undefined for unknown model ID', () => {
            expect(getModelContextWindow('unknown-model-xyz')).toBeUndefined();
        });

        it('all registered models have a contextWindow set', () => {
            for (const model of getAllModels()) {
                expect(model.contextWindow).toBeDefined();
                expect(model.contextWindow).toBeGreaterThan(0);
            }
        });
    });

    // ========================================================================
    // fetchModelsFromClient
    // ========================================================================

    describe('fetchModelsFromClient()', () => {
        const mockModels = [
            {
                id: 'claude-sonnet-4.6',
                name: 'Claude Sonnet 4.6',
                capabilities: {
                    supports: { vision: true, reasoningEffort: false },
                    limits: { max_context_window_tokens: 200_000 },
                },
            },
        ];

        function makeClient(overrides?: Partial<IModelListClient>): IModelListClient {
            return {
                start: vi.fn().mockResolvedValue(undefined),
                stop: vi.fn().mockResolvedValue(undefined),
                listModels: vi.fn().mockResolvedValue(mockModels),
                ...overrides,
            };
        }

        it('starts the client, calls listModels, and returns results', async () => {
            const client = makeClient();
            const result = await fetchModelsFromClient(client);

            expect(client.start).toHaveBeenCalledOnce();
            expect(client.listModels).toHaveBeenCalledOnce();
            expect(result).toEqual(mockModels);
        });

        it('stops the client after successful listModels', async () => {
            const client = makeClient();
            await fetchModelsFromClient(client);

            expect(client.stop).toHaveBeenCalledOnce();
        });

        it('stops the client even when listModels throws', async () => {
            const client = makeClient({
                listModels: vi.fn().mockRejectedValue(new Error('API error')),
            });

            await expect(fetchModelsFromClient(client)).rejects.toThrow('API error');
            expect(client.stop).toHaveBeenCalledOnce();
        });

        it('does not throw if stop() fails after listModels error', async () => {
            const client = makeClient({
                listModels: vi.fn().mockRejectedValue(new Error('list failed')),
                stop: vi.fn().mockRejectedValue(new Error('stop failed')),
            });

            await expect(fetchModelsFromClient(client)).rejects.toThrow('list failed');
        });

        it('does not throw if stop() fails after successful listModels', async () => {
            const client = makeClient({
                stop: vi.fn().mockRejectedValue(new Error('stop failed')),
            });

            const result = await fetchModelsFromClient(client);
            expect(result).toEqual(mockModels);
        });

        it('returns an empty array when listModels returns empty', async () => {
            const client = makeClient({ listModels: vi.fn().mockResolvedValue([]) });
            const result = await fetchModelsFromClient(client);
            expect(result).toEqual([]);
        });

        it('propagates errors from start()', async () => {
            const client = makeClient({
                start: vi.fn().mockRejectedValue(new Error('start failed')),
            });

            await expect(fetchModelsFromClient(client)).rejects.toThrow('start failed');
            expect(client.stop).toHaveBeenCalledOnce();
        });
    });
});
