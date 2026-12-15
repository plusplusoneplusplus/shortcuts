/**
 * The user's project order (ProjectService.ReorderProjects, Project.sort_order),
 * shared by the real server and the mock so both sort the same way.
 *
 * The server keeps one saved list of project ids. A project's place is:
 *   1. pinned projects before the rest;
 *   2. projects missing from the saved list (created since the last reorder)
 *      first, by name;
 *   3. then the saved list's order.
 */

export interface OrderableProject {
    id: string;
    name: string;
    pinned: boolean;
}

/** The most ids one ReorderProjects call takes. */
export const MAX_REORDER_PROJECTS = 1000;

/** Sort projects into the user's order (pinned first). Returns a new array. */
export function sortProjectsByOrder<T extends OrderableProject>(projects: readonly T[], savedOrder: readonly string[]): T[] {
    const place = new Map<string, number>();
    savedOrder.forEach((id, i) => { if (!place.has(id)) {place.set(id, i);} });
    return [...projects].sort((a, b) => {
        if (a.pinned !== b.pinned) {return a.pinned ? -1 : 1;}
        const pa = place.get(a.id);
        const pb = place.get(b.id);
        if (pa === undefined || pb === undefined) {
            if (pa !== pb) {return pa === undefined ? -1 : 1;}
            return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id);
        }
        return pa - pb;
    });
}

/**
 * Apply a reorder to the current full order (every project's id, already
 * sorted by `sortProjectsByOrder`): the moved ids take the places they hold
 * now, in the given order; the rest stay put. Ids not in `current` are
 * skipped. Throws on a repeated id.
 */
export function applyProjectReorder(current: readonly string[], moved: readonly string[]): string[] {
    const seen = new Set<string>();
    for (const id of moved) {
        if (seen.has(id)) {throw new ProjectReorderError(`project ${id} is listed twice`);}
        seen.add(id);
    }
    const known = new Set(current);
    const queue = moved.filter(id => known.has(id));
    const movedSet = new Set(queue);
    let next = 0;
    return current.map(id => (movedSet.has(id) ? queue[next++] : id));
}

/** Move one id to the front of the full order (a newly pinned project lands on top of Pinned). */
export function moveProjectToFront(current: readonly string[], id: string): string[] {
    return [id, ...current.filter(x => x !== id)];
}

export class ProjectReorderError extends Error {}
