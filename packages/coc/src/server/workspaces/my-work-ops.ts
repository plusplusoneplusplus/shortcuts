/**
 * My Work task-list operations: the checkbox lines of the My Work notes
 * `Action Items.md` and `Follow Ups.md`. WorkItemService serves them under
 * repo id `my_work`; nothing else reaches these files through the API.
 */

import * as fs from 'fs';
import * as path from 'path';
import { getNotesRoot } from '../notes/notes-paths';
import { MY_WORK_WORKSPACE_ID } from './my-work-workspace';
import {
    addActionItem,
    addFollowUp,
    archiveCheckedActionItems,
    parse,
    patchActionItem,
    patchFollowUp,
    type ParsedTasks,
    type TaskPatch,
} from './my-work-tasks';

export interface MyWorkOps {
    /** Both lists, parsed fresh from disk. */
    listTasks(): Promise<ParsedTasks>;
    /** Rewrite one line; false when no line has that id any more. */
    patchTask(id: string, patch: TaskPatch): Promise<boolean>;
    /** Append an action item, or a follow-up under `person`'s heading. */
    addTask(input: { text: string; person?: string }): Promise<{ id: string }>;
    /** Move every checked action item under `## Archive`. */
    archiveChecked(): Promise<number>;
}

/** Read a notes file, treating a missing file as empty content. */
async function readFileOrEmpty(filePath: string): Promise<string> {
    try {
        return await fs.promises.readFile(filePath, 'utf-8');
    } catch {
        return '';
    }
}

async function write(filePath: string, content: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, content, 'utf-8');
}

export function createMyWorkOps(dataDir: string): MyWorkOps {
    const file = (name: string) => path.join(getNotesRoot(dataDir, MY_WORK_WORKSPACE_ID), name);
    const actionItemsPath = () => file('Action Items.md');
    const followUpsPath = () => file('Follow Ups.md');

    return {
        async listTasks() {
            const [actionContent, followContent] = await Promise.all([
                readFileOrEmpty(actionItemsPath()),
                readFileOrEmpty(followUpsPath()),
            ]);
            return parse(actionContent, followContent);
        },

        async patchTask(id, patch) {
            // Read-modify-write: re-read fresh, patch the one target line, write.
            const aiPath = actionItemsPath();
            const nextAction = patchActionItem(await readFileOrEmpty(aiPath), id, patch);
            if (nextAction !== null) {
                await write(aiPath, nextAction);
                return true;
            }
            const fuPath = followUpsPath();
            const nextFollow = patchFollowUp(await readFileOrEmpty(fuPath), id, patch);
            if (nextFollow !== null) {
                await write(fuPath, nextFollow);
                return true;
            }
            return false;
        },

        async addTask({ text, person }) {
            if (person) {
                const fuPath = followUpsPath();
                const { content, id } = addFollowUp(await readFileOrEmpty(fuPath), person, text);
                await write(fuPath, content);
                return { id };
            }
            const aiPath = actionItemsPath();
            const { content, id } = addActionItem(await readFileOrEmpty(aiPath), text);
            await write(aiPath, content);
            return { id };
        },

        async archiveChecked() {
            const aiPath = actionItemsPath();
            const { content, archived } = archiveCheckedActionItems(await readFileOrEmpty(aiPath));
            if (archived > 0) {await write(aiPath, content);}
            return archived;
        },
    };
}
