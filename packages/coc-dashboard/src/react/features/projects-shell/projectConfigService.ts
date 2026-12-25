/** A project's settings as a JSON file (ProjectService; served by coc-server only). */
import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, type ExportProjectResponse, type ImportProjectResponse } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';
import { tr } from '../../../i18n';

const projects = (baseUrl?: string) => createRpcClient(ProjectService, rpcTargetForBaseUrl(baseUrl));

async function served<T>(answer: Promise<T>): Promise<T> {
    try {
        return await answer;
    } catch (err) {
        if (ConnectError.from(err).code === Code.Unimplemented) throw new Error(tr('projects.settingsFilesNotServed'));
        throw err;
    }
}

export function exportProject(projectId: string, baseUrl?: string): Promise<ExportProjectResponse> {
    return served(projects(baseUrl).exportProject({ projectId }));
}

/** Where to import a file: into `projectId`, or into a new project. */
export interface ProjectImport {
    json: string;
    projectId?: string;
    /** Absolute paths by the folder's name in the file. */
    folders: Record<string, string>;
}

/** What importing would change; saves nothing. */
export function previewProjectImport(from: ProjectImport, baseUrl?: string): Promise<ImportProjectResponse> {
    return served(projects(baseUrl).importProject({ ...from, validateOnly: true }));
}

export function importProject(from: ProjectImport, baseUrl?: string): Promise<ImportProjectResponse> {
    return served(projects(baseUrl).importProject(from));
}
