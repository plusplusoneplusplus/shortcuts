/** Shared request controls, membership split and ordered fan-out for repository-group searches. */
import type { RepoGroupMember } from './repo-group-workspace';

export { groupSearchSummary } from '@plusplusoneplusplus/coc-native';

export const GROUP_SEARCH_CONCURRENCY = 4;

export type LiveGroupMember = RepoGroupMember & { name: string };

/** Split members into live ones (with membership index) and stale ones, in membership order. */
export function partitionGroupMembers(members: readonly RepoGroupMember[]): {
    live: { member: LiveGroupMember; memberIndex: number }[];
    stale: RepoGroupMember[];
} {
    const live: { member: LiveGroupMember; memberIndex: number }[] = [];
    const stale: RepoGroupMember[] = [];
    members.forEach((member, memberIndex) => {
        if (member.stale || member.name === undefined) stale.push(member);
        else live.push({ member: member as LiveGroupMember, memberIndex });
    });
    return { live, stale };
}

/** Dispatch at most `concurrency` jobs, retaining the input membership order. */
export async function mapBounded<T, R>(
    items: readonly T[],
    concurrency: number,
    fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
    const results = new Array<R>(items.length);
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await fn(items[index], index);
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return results;
}

