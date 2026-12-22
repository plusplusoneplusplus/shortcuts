/**
 * Every project's sort_order (Project.sort_order, set by UpdateProject). The
 * saved order is read by coc-native; the sorting rules live in coc-api's
 * project-order so the mock server sorts the same way.
 */
import { sortProjectsByOrder, type OrderableProject } from '@plusplusoneplusplus/coc-api';
import { readSavedProjectOrder } from '@plusplusoneplusplus/coc-native';

/** Each project's index in the user's order, pinned first. */
export function projectSortOrders(dataDir: string, projects: readonly OrderableProject[]): Map<string, number> {
    return new Map(sortProjectsByOrder(projects, readSavedProjectOrder(dataDir)).map((p, i) => [p.id, i]));
}
