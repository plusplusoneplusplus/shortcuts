/** `reply_page_comment`: the agent answers a comment the user pinned to a web page in CoC's browser. */
import type { Tool } from '../../agents';
import { MAX_PAGE_COMMENT_LENGTH, notifyPageCommentsChanged, PageCommentStore } from '../comments/page-comments';
import { nativeTool } from './native-tool';

export interface PageCommentToolDeps {
    dataDir: string;
    workspaceId: string;
    /** Only this chat's comments can be answered. */
    processId: string;
}

export function createReplyPageCommentTool({ dataDir, workspaceId, processId }: PageCommentToolDeps): Tool<any> {
    const store = new PageCommentStore(dataDir);
    return nativeTool<any>('reply_page_comment', {
        sync: true,
        context: () => ({ maxLength: MAX_PAGE_COMMENT_LENGTH }),
        host: {
            'pageComments.list': () => store.read(workspaceId, processId),
            'pageComments.save': (comments: ReturnType<PageCommentStore['read']>) => {
                store.update(workspaceId, processId, () => comments);
                notifyPageCommentsChanged(dataDir, workspaceId, processId);
            },
        },
    });
}
