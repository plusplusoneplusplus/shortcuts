/**
 * Seed process records straight into a store. The server has no REST route
 * for raw process writes; suites that need a record in a given state write it
 * here instead.
 */

import type { AIProcess, ProcessStore } from '@plusplusoneplusplus/forge';
import { deserializeProcess } from '@plusplusoneplusplus/forge';

/** A process record in its JSON shape (dates as ISO strings), plus an optional `workspaceId`. */
export type SeedProcessBody = Record<string, any> & { id: string };

/** Add a process built from its JSON shape; `workspaceId` lands in its metadata. */
export async function seedProcess(store: ProcessStore, body: SeedProcessBody): Promise<AIProcess> {
    const proc: AIProcess = deserializeProcess({
        promptPreview: body.promptPreview ?? `Process ${body.id}`,
        fullPrompt: body.fullPrompt ?? '',
        status: body.status ?? 'running',
        startTime: body.startTime ?? new Date().toISOString(),
        ...body,
    } as any);
    if (body.workspaceId) {
        proc.metadata = {
            type: proc.metadata?.type ?? proc.type ?? 'unknown',
            ...proc.metadata,
            workspaceId: body.workspaceId,
        };
    }
    await store.addProcess(proc);
    return proc;
}

/** Write raw fields of a process (status, result, error, endTime, turns, ...). */
export async function patchProcess(store: ProcessStore, id: string, fields: Record<string, any>): Promise<void> {
    const updates: Partial<AIProcess> = { ...fields };
    if (typeof fields.endTime === 'string') updates.endTime = new Date(fields.endTime);
    await store.updateProcess(id, updates);
}
