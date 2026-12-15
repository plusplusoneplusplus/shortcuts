/**
 * The user's saved project order (Project.sort_order, set by UpdateProject): one list of
 * project ids in `<dataDir>/project-order.json`. Sorting rules live in
 * coc-api's project-order so the mock server sorts the same way.
 */
import * as fs from 'fs';
import * as path from 'path';
import { sortProjectsByOrder, type OrderableProject } from '@plusplusoneplusplus/coc-api';

export const PROJECT_ORDER_FILE_NAME = 'project-order.json';

const orderPath = (dataDir: string) => path.join(dataDir, PROJECT_ORDER_FILE_NAME);

/** The saved order; empty when nothing was saved or the file is unreadable. */
export function readSavedProjectOrder(dataDir: string): string[] {
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(orderPath(dataDir), 'utf-8'));
        const ids = (parsed as { order?: unknown })?.order;
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
    } catch {
        return [];
    }
}

export function writeSavedProjectOrder(dataDir: string, ids: readonly string[]): void {
    fs.mkdirSync(dataDir, { recursive: true });
    const file = orderPath(dataDir);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ order: ids }, null, 2) + '\n', 'utf-8');
    fs.renameSync(tmp, file);
}

/** Every project's sort_order (its index in the user's order, pinned first). */
export function projectSortOrders(dataDir: string, projects: readonly OrderableProject[]): Map<string, number> {
    return new Map(sortProjectsByOrder(projects, readSavedProjectOrder(dataDir)).map((p, i) => [p.id, i]));
}
