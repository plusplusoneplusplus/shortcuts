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
import { resolveSwitchablePlanFiles } from '../../../../../src/server/spa/client/react/features/chat/implementPlanFiles';

const CHAT_DETAIL_SOURCE = resolve(
    __dirname,
    '../../../../../src/server/spa/client/react/features/chat/ChatDetail.tsx',
);

const source = readFileSync(CHAT_DETAIL_SOURCE, 'utf-8');
// Implementation-run state and plan detection live in hooks ChatDetail calls.
const runsSource = readFileSync(resolve(CHAT_DETAIL_SOURCE, '../hooks/useImplementationRuns.ts'), 'utf-8');
const planArtifactsSource = readFileSync(resolve(CHAT_DETAIL_SOURCE, '../hooks/useDetectedPlanArtifacts.ts'), 'utf-8');

describe('ChatDetail implement-plan handoff', () => {
    it('imports ImplementPlanCard from the chat features folder', () => {
        expect(source).toContain("import { ImplementPlanCard } from './ImplementPlanCard'");
    });

    it('imports ImplementationRecord and ExistingRun types', () => {
        expect(runsSource).toContain("import type { ImplementationRecord, ExistingRun, RunLiveStatus } from '../ImplementPlanCard'");
        expect(source).toContain('const resolvedRuns = useImplementationRuns(');
    });

    it('gates rendering on terminal status, not busy, Ask mode, and a known plan path', () => {
        const guard = source.match(
            /isTerminal\s*&&\s*!planChatBusy\s*&&\s*resolveLoadedTaskMode\(task\)\s*===\s*'ask'\s*&&\s*effectivePlanPath/,
        );
        expect(guard).not.toBeNull();
    });

    it('passes effectivePlanPath, workspaceId, and workingDirectory to the card', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        const block = cardBlock![0];
        expect(block).toContain('planFilePath={effectivePlanPath}');
        expect(block).toContain('workspaceId={workspaceId}');
        expect(block).toContain('workingDirectory={workingDirectory}');
        expect(block).toContain('onImplemented=');
    });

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

    it('navigates by dispatching SELECT_QUEUE_TASK in the onImplemented handler', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        expect(cardBlock![0]).toContain("queueDispatch({ type: 'SELECT_QUEUE_TASK'");
    });

    it('passes existingRuns (resolvedRuns) and onViewRun to the card', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        const block = cardBlock![0];
        expect(block).toContain('existingRuns={resolvedRuns}');
        expect(block).toContain('onViewRun=');
    });

    it('passes availableTargets (implementTargets) to the card', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        expect(cardBlock![0]).toContain('availableTargets={implementTargets}');
    });

    it('routes onViewRun to the run target server (targetWorkspaceId ?? workspaceId)', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        const block = cardBlock![0];
        expect(block).toMatch(/onViewRun=\{\(runProcessId,\s*targetWorkspaceId\)/);
        expect(block).toContain('repoId: targetWorkspaceId ?? workspaceId');
    });

    it('builds implementTargets whenever the repos context is available', () => {
        expect(source).toContain("import { buildImplementTargets } from './implementTargets'");
        expect(source).toContain('const implementTargets = useMemo(');
        expect(source).toMatch(/if\s*\(!reposCtx\)\s*return undefined/);
    });

    it('resolves remote run status via the target-routed client', () => {
        expect(runsSource).toContain('getCocClientForWorkspace');
        expect(runsSource).toMatch(/run\.isRemoteTarget\s*\?\s*getCocClientForWorkspace\(run\.targetWorkspaceId\)/);
    });

    it('reads run and source process headers without downloading conversations', () => {
        // Status and PR sync need only status/metadata; a long chat can be tens of MB.
        const runReads = runsSource.match(/runClient\.processes\.get\([^)]*\)/g) ?? [];
        expect(runReads).toHaveLength(2);
        for (const call of [...runReads, ...(runsSource.match(/client\.processes\.get\(processId[^)]*\)/g) ?? [])]) {
            expect(call).toContain("{ exclude: 'conversation' }");
        }
        expect(runsSource).toContain("await client.processes.get(processId, { exclude: 'conversation' })");
    });

    it('passes sourceProcessId and sourceMetadata for persistence', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        const block = cardBlock![0];
        expect(block).toContain('sourceProcessId=');
        expect(block).toContain('sourceMetadata=');
    });

    it('routes file-backed plans through the shared note routing (panel tab or docked canvas)', () => {
        const handler = source.match(/const handleOpenPlanFile[\s\S]*?\n    }, \[openFileRef, workspaceId\]\);/);
        expect(handler).not.toBeNull();
        expect(handler![0]).toContain("kind: 'note'");
        expect(handler![0]).toContain('wsId: workspaceId');
        expect(handler![0]).toContain('openFileRef(');
        expect(handler![0]).not.toContain('sourceCanvas.open(');

        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        expect(cardBlock![0]).toContain('onOpenPlanFile={effectivePlanCanvasId ? undefined : handleOpenPlanFile}');
    });

    it('passes onRecordPersisted for optimistic local update', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        expect(cardBlock![0]).toContain('onRecordPersisted=');
    });

    it('defines planChatBusy predicate gating on sending, isActiveGeneration, and pendingQueue', () => {
        const predicate = source.match(
            /const\s+planChatBusy\s*=\s*sending\s*\|\|\s*isActiveGeneration\s*\|\|\s*\(pendingQueue\?\.\s*length\s*\?\?\s*0\)\s*>\s*0/,
        );
        expect(predicate).not.toBeNull();
    });

    it('planChatBusy is derived right after isTerminal', () => {
        // isTerminal comes from deriveFollowUpAvailability; planChatBusy follows that call directly.
        expect(source).toMatch(/\bisTerminal\b[^}]*\}\s*=\s*deriveFollowUpAvailability\(\{[\s\S]*?\}\);\n\s*const planChatBusy =/);
    });

    // Regression: a remote report's plan path used to be enqueued on the LOCAL
    // server as "Follow the instruction /home/.../x.plan.md." because the card
    // never learned the source workspace was remote.
    it('passes the source workspace remote identity to the card', () => {
        const cardBlock = source.match(/<ImplementPlanCard[\s\S]*?\/>/);
        expect(cardBlock).not.toBeNull();
        const block = cardBlock![0];
        expect(block).toContain('sourceIsRemote={sourceRemoteInfo.isRemote}');
        expect(block).toContain('sourceBaseUrl={sourceRemoteInfo.baseUrl}');
    });

    it('derives source remote identity from repos, clone registry, and local workspace membership', () => {
        expect(source).toContain('const sourceRemoteInfo = useMemo(');
        expect(source).toContain('isRemoteWorkspace(repoWs)');
        expect(source).toContain('lookupCloneBaseUrl(workspaceId)');
        expect(source).toMatch(/appState\.workspaces\.some\(\(ws: any\) => ws\?\.id === workspaceId\)/);
    });

    it('feeds the current workspace remote identity into buildImplementTargets', () => {
        const call = source.match(/buildImplementTargets\(reposCtx\.repos,\s*\{[\s\S]*?\}\)/);
        expect(call).not.toBeNull();
        expect(call![0]).toContain('isRemote: sourceRemoteInfo.isRemote');
        expect(call![0]).toContain('baseUrl: sourceRemoteInfo.baseUrl');
        expect(call![0]).toContain('serverLabel: sourceRemoteInfo.serverLabel');
    });

    it('resolves implementation runs from task metadata', () => {
        expect(runsSource).toContain('rawImplementations');
        expect(runsSource).toContain('task?.metadata?.implementations');
        expect(source).toContain('resolvedRuns');
    });
});
