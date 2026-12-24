/**
 * `resolve_comment` tool and its resolution tracker, made per AI call so
 * concurrent calls never share resolutions. A turn that `coc-server` runs has
 * its own there (`rust/server/src/agent_tools/resolved_comments.rs`).
 */

import { callNativeToolSync, nativeTool } from './native-tool';

interface ResolveCommentArgs {
    commentId: string;
    summary: string;
}

/** The tool of a turn that `coc-server` runs, which keeps what is resolved. */
export const servedResolveCommentTool = () => nativeTool<ResolveCommentArgs>('resolve_comment', { served: true });

export function createResolveCommentTool() {
    const resolvedIds = new Map<string, string>(); // commentId → summary
    const binding = { host: { 'comments.resolved': (id: string, summary: string) => { resolvedIds.set(id, summary); } } };
    const tool = {
        ...nativeTool<ResolveCommentArgs>('resolve_comment', binding),
        handler: (args: ResolveCommentArgs) => callNativeToolSync<{ resolved: true; commentId: string }>('resolve_comment', args, binding),
    };

    return {
        tool,
        getResolvedIds: () => [...resolvedIds.keys()],
        getResolutions: () => new Map(resolvedIds),
    };
}
