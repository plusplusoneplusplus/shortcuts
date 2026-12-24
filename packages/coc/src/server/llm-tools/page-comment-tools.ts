/** `reply_page_comment`: the agent answers a comment the user pinned to a web page in CoC's browser. */
import { llmToolDefinition, storeOwner } from '@plusplusoneplusplus/coc-native';
import { defineTool, servedByCocServer, type Tool } from '../../agents/types';
import { notifyPageCommentsChanged, PageCommentStore } from '../comments/page-comments';

export interface PageCommentToolDeps {
    dataDir: string;
    workspaceId: string;
    /** Only this chat's comments can be answered. */
    processId: string;
}

export function createReplyPageCommentTool({ dataDir, workspaceId, processId }: PageCommentToolDeps): Tool<any> {
    const store = new PageCommentStore(dataDir);
    const tool = defineTool<any>('reply_page_comment', {
        ...llmToolDefinition('reply_page_comment'),
        // The store's owner runs the tool, so its read and write are one step.
        handler: async args => {
            const result = await store.agentReply(workspaceId, processId, args);
            if (result.success) notifyPageCommentsChanged(dataDir, workspaceId, processId);
            return result;
        },
    });
    // The store's owner answers the agent too.
    return storeOwner('comments') === 'server'
        ? servedByCocServer(tool, { context: () => ({ workspaceId, processId }), host: () => ({}) }) : tool;
}
