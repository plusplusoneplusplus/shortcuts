import type { FileChange } from './FileTree';
import { normalizeStatus } from './FileTree';

export function reviewFileKey(file: FileChange): string { return file.id ?? file.path; }

export function reviewFileStatus(status: string) { return normalizeStatus(status).replace(/^([RC])\d+$/, '$1'); }

export type ReviewFileKind = 'all' | 'source' | 'tests' | 'docs';
export function reviewFileParts(path: string) {
    // Git lists an untracked folder (often a nested repository) as `dir/`:
    // name it `dir/` in its parent, not as a nameless entry inside itself.
    const folder = path.endsWith('/');
    const trimmed = folder ? path.replace(/\/+$/, '') : path;
    const slash = trimmed.lastIndexOf('/');
    return { name: trimmed.slice(slash + 1) + (folder ? '/' : ''), directory: slash < 0 ? '.' : trimmed.slice(0, slash) };
}
export function reviewFileKind(path: string): Exclude<ReviewFileKind, 'all'> {
    if (/(^|\/)(__tests__|tests?|specs?)(\/|\.)|\.(test|spec)\.[^/]+$/i.test(path)) return 'tests';
    if (/(^|\/)(docs?|notes)(\/|$)|\.(mdx?|rst|txt)$/i.test(path)) return 'docs';
    return 'source';
}
export function filterReviewFiles(files: FileChange[], query: string, kind: ReviewFileKind,
    status: string, hideViewed: boolean, viewed: ReadonlySet<string>) {
    const needle = query.trim().toLowerCase();
    return files.filter(file => (!needle || `${file.path}\n${file.oldPath ?? ''}`.toLowerCase().includes(needle))
        && (kind === 'all' || reviewFileKind(file.path) === kind)
        && (status === 'all' || reviewFileStatus(file.status) === status)
        && (!hideViewed || !viewed.has(reviewFileKey(file))));
}
export function groupReviewFiles(files: FileChange[]) {
    const groups = new Map<string, FileChange[]>();
    for (const file of files) {
        const { directory } = reviewFileParts(file.path);
        const group = groups.get(directory);
        if (group) group.push(file); else groups.set(directory, [file]);
    }
    return [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([directory, entries]) => ({
        directory, files: [...entries].sort((a, b) => a.path.localeCompare(b.path)),
    }));
}
/** Folder prefix shared by every directory, leaving at least one segment for each group header ('' when none). */
export function commonReviewDirectory(directories: string[]): string {
    const parts = directories.map(directory => directory === '.' ? [] : directory.split('/'));
    if (!parts.length) return '';
    const limit = Math.min(...parts.map(segments => segments.length)) - 1;
    let shared = 0;
    while (shared < limit && parts.every(segments => segments[shared] === parts[0][shared])) shared++;
    return parts[0].slice(0, shared).join('/');
}
