/**
 * @vitest-environment node
 *
 * Source-level wiring tests for the ImplementPlanCard handoff in ChatDetail.
 *
 * We verify that ChatDetail.tsx imports ImplementPlanCard and gates its render
 * on the required conditions: terminal status, Ask mode, and a known plan file
 * path. Also verifies that the new existing-runs props are wired.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { resolveSwitchablePlanFiles } from '../../../../src/react/features/chat/implementPlanFiles';

const CHAT_DETAIL_SOURCE = resolve(
    __dirname,
    '../../../../src/react/features/chat/ChatDetail.tsx',
);

const source = readFileSync(CHAT_DETAIL_SOURCE, 'utf-8');
const planArtifactsSource = readFileSync(resolve(CHAT_DETAIL_SOURCE, '../hooks/useDetectedPlanArtifacts.ts'), 'utf-8');

describe('ChatDetail implement-plan handoff', () => {
    // Regression: persisting the first detected plan to metadata used to make
    // `planPath` truthy and collapse this list to [], hiding every other plan.
    it('keeps every detected plan switchable when no task path was explicit', () => {
        const detectedPlanFiles = ['/repo/a.plan.md', '/repo/b.plan.md'];
        expect(resolveSwitchablePlanFiles({ detectedPlanFiles })).toEqual(detectedPlanFiles);
    });

    it('keeps explicit task paths and canvas-backed plans single-plan', () => {
        const detectedPlanFiles = ['/repo/a.plan.md', '/repo/b.plan.md'];
        expect(resolveSwitchablePlanFiles({
            detectedPlanFiles,
            explicitPlanPath: '/repo/input.plan.md',
        })).toEqual([]);
        expect(resolveSwitchablePlanFiles({
            detectedPlanFiles,
            effectivePlanCanvasId: 'canvas-plan',
        })).toEqual([]);
    });

    it('derives switchable plans from the explicit task path, not persisted plan metadata', () => {
        expect(source).toContain('const explicitPlanPath =');
        expect(source).toMatch(/useDetectedPlanArtifacts\(\{[^}]*explicitPlanPath[^}]*\}\)/);
        expect(planArtifactsSource).toContain('resolveSwitchablePlanFiles({');
        expect(planArtifactsSource).toContain('explicitPlanPath,');
        for (const text of [source, planArtifactsSource]) {
            expect(text).not.toContain('() => (planPath || effectivePlanCanvasId ? [] : detectedPlanFiles)');
        }
    });
});
