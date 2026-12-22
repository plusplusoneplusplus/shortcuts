/** Task folder shapes returned by the server, for the folder pickers. */

export interface TaskFolder {
    name: string;
    relativePath: string;
    /** Absolute path to the folder (populated by the server) */
    folderPath?: string;
    children: TaskFolder[];
    documentGroups: TaskDocumentGroup[];
    singleDocuments: TaskDocument[];
    /** Absolute filesystem path of the task root this folder belongs to */
    taskRootPath?: string;
}

export interface TaskDocumentGroup {
    baseName: string;
    documents: TaskDocument[];
    isArchived: boolean;
}

export interface TaskDocument {
    baseName: string;
    docType?: string;
    fileName: string;
    relativePath?: string;
    status?: string;
    isArchived: boolean;
    /** Absolute filesystem path of the task root this document belongs to */
    taskRootPath?: string;
}

function getPathSegments(relativePath: string): string[] {
    return relativePath.split(/[\\/]/).filter(Boolean);
}

export function isGitMetadataFolder(folder: TaskFolder): boolean {
    if (folder.name === '.git') {
        return true;
    }
    return getPathSegments(folder.relativePath ?? '').includes('.git');
}

export function filterGitMetadataFolders(folder: TaskFolder): TaskFolder {
    const children = Array.isArray(folder.children) ? folder.children : [];

    return {
        ...folder,
        children: children
            .filter((child) => !isGitMetadataFolder(child))
            .map((child) => filterGitMetadataFolders(child)),
    };
}
