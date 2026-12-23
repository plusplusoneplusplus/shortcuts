import * as fs from 'fs';
import * as path from 'path';

const settingsFile = (dataDir: string, workspaceId: string) => path.join(dataDir, 'repos', workspaceId, 'tasks-settings.json');

/** Writes a workspace's task settings file as it is on disk, without the checks the setting applies. */
export function writeTasksSettings(dataDir: string, workspaceId: string, settings: { folderPaths: string[] }): void {
    const file = settingsFile(dataDir, workspaceId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(settings, null, 2));
}

export function readTasksSettings(dataDir: string, workspaceId: string): { folderPaths: string[] } {
    return JSON.parse(fs.readFileSync(settingsFile(dataDir, workspaceId), 'utf8'));
}
