/**
 * Client for a project's shared files (FileService's PROJECT_FILES root; raw
 * bytes from `/api/raw?root=project-files`): the
 * project's `files/` folder that every chat can read and write, and the files
 * pinned into every chat's context. Remote projects go to their own server.
 */
import { rawFilePath } from '@plusplusoneplusplus/coc-shared/coc';
import { getCocClientFor } from '../../api/cocClient';
import { projectFiles } from '../../api/files';
import { getApiBase } from '../../utils/config';

export interface ProjectFileEntry {
    /** Path relative to the files folder. */
    path: string;
    name: string;
    type: 'file' | 'folder';
    size?: number;
    modifiedAt: string;
}

export interface ProjectFilesListing {
    /** The folder on the project's server (shown, never opened by the browser). */
    root: string;
    /** The listed folder, relative; '' is the top. */
    path: string;
    entries: ProjectFileEntry[];
    pinnedFiles: string[];
    storage: { usedBytes: number; freeBytes?: number };
}

export function listProjectFiles(groupId: string, folder: string, baseUrl?: string): Promise<ProjectFilesListing> {
    return projectFiles(getCocClientFor(baseUrl)).list(groupId, folder);
}

/** Upload one file into `folder` (keeps its name). */
export async function uploadProjectFile(groupId: string, folder: string, file: File, baseUrl?: string): Promise<ProjectFileEntry> {
    const contentBase64 = await readBase64(file);
    const target = folder ? `${folder}/${file.name}` : file.name;
    return (await projectFiles(getCocClientFor(baseUrl)).write(groupId, target, contentBase64)).entry;
}

export function createProjectFolder(groupId: string, folder: string, baseUrl?: string): Promise<{ entry: ProjectFileEntry }> {
    return projectFiles(getCocClientFor(baseUrl)).createFolder(groupId, folder);
}

export function moveProjectFile(groupId: string, from: string, to: string, baseUrl?: string): Promise<{ pinnedFiles: string[] }> {
    return projectFiles(getCocClientFor(baseUrl)).move(groupId, from, to);
}

export function pinProjectFile(groupId: string, filePath: string, pinned: boolean, baseUrl?: string): Promise<{ pinnedFiles: string[] }> {
    return projectFiles(getCocClientFor(baseUrl)).pin(groupId, filePath, pinned);
}

export function deleteProjectFile(groupId: string, filePath: string, baseUrl?: string): Promise<{ pinnedFiles: string[] }> {
    return projectFiles(getCocClientFor(baseUrl)).remove(groupId, filePath);
}

/** Where the browser opens (or, with `download`, saves) a project file. */
export function projectFileUrl(groupId: string, filePath: string, baseUrl?: string, download = false): string {
    const api = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/api` : getApiBase();
    return `${api}${rawFilePath({ root: 'project-files', id: groupId, download, path: filePath })}`;
}

function readBase64(file: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result ?? '');
            resolve(result.slice(result.indexOf(',') + 1));
        };
        reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
        reader.readAsDataURL(file);
    });
}
