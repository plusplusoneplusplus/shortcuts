import { describe, expect, it } from 'vitest';
import { TASK_GENERATION_TIMEOUT_MS, taskGenerationTask } from '../src/task-generation';

describe('taskGenerationTask', () => {
    it('builds the queue task body the Generate Task dialog used to POST', () => {
        const task = taskGenerationTask('ws-1', {
            prompt: '  Add a cache  ',
            targetFolder: 'feature/x',
            name: 'cache-plan',
            depth: 'deep',
            model: 'm1',
            provider: 'claude',
            reasoningEffort: 'high',
            effortTier: 'max',
            priority: 'high',
            autoProviderRouting: true,
            images: ['data:image/png;base64,AA=='],
        });
        expect(task).toEqual({
            type: 'chat',
            priority: 'high',
            repoId: 'ws-1',
            payload: {
                kind: 'chat',
                mode: 'ask',
                prompt: 'Add a cache',
                workspaceId: 'ws-1',
                model: 'm1',
                provider: 'claude',
                reasoningEffort: 'high',
                images: ['data:image/png;base64,AA=='],
                context: {
                    autoProviderRouting: { requested: true },
                    taskGeneration: { targetFolder: 'feature/x', name: 'cache-plan', depth: 'deep', images: ['data:image/png;base64,AA=='] },
                },
            },
            config: { model: 'm1', timeoutMs: TASK_GENERATION_TIMEOUT_MS, reasoningEffort: 'high', effortTier: 'max' },
            displayName: 'cache-plan',
        });
    });

    it('defaults priority, omits unset fields and names the task from the prompt', () => {
        const task = taskGenerationTask('ws-1', { prompt: 'x'.repeat(80), model: '  ' }) as any;
        expect(task.priority).toBe('normal');
        expect(task.payload.model).toBeUndefined();
        expect(task.payload.images).toBeUndefined();
        expect(task.payload.context).toEqual({ taskGeneration: {} });
        expect(task.config).toEqual({ timeoutMs: TASK_GENERATION_TIMEOUT_MS });
        expect(task.displayName).toBe('x'.repeat(60));
    });

    it('sends at most 10 images', () => {
        const images = Array.from({ length: 12 }, (_, i) => `data:image/png;base64,${i}`);
        expect((taskGenerationTask('ws-1', { prompt: 'p', images }) as any).payload.images).toHaveLength(10);
    });

    it('throws on an empty prompt', () => {
        expect(() => taskGenerationTask('ws-1', { prompt: '   ' })).toThrow('prompt is required');
    });
});
