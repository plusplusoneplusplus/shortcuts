/**
 * The user's project order (Project.sort_order, written by UpdateProject),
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
 * Move one id to `place` (from 0) in the full order (every project's id,
 * already sorted by `sortProjectsByOrder`); the ids between shift by one. A
 * place past the end moves it last; an unknown id leaves the order as is.
 */
export function moveProjectToPlace(current: readonly string[], id: string, place: number): string[] {
    if (!current.includes(id)) {return [...current];}
    const rest = current.filter(x => x !== id);
    const at = Math.max(0, Math.min(place, rest.length));
    return [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** Move one id to the front of the full order (a newly pinned project lands on top of Pinned). */
export function moveProjectToFront(current: readonly string[], id: string): string[] {
    return [id, ...current.filter(x => x !== id)];
}
