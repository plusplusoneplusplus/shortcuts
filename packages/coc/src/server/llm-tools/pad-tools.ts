/** Per-invocation `pad_set` tool: the agent writes key facts to the chat's Chat Pad. It never reads it back. */
import type { Tool } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { ChatPadStore } from '@plusplusoneplusplus/coc-native';
import { emitPadUpdated } from '../streaming/sse-handler';
import { nativeTool } from './native-tool';

export interface PadToolsDeps {
    workspaceId: string;
    processId: string;
    processStore?: ProcessStore;
    padStore: ChatPadStore;
}

export function createPadSetTool({ workspaceId, processId, processStore, padStore }: PadToolsDeps): { tool: Tool<any> } {
    const tool = nativeTool<any>('pad_set', {
        sync: true,
        served: true,
        context: () => ({ workspaceId, processId }),
        host: {
            'pad.set': (key: string, value: string) => padStore.setValue(workspaceId, processId, key, value, 'ai'),
            'pad.updated': (pad: ReturnType<ChatPadStore['setValue']>['pad'], changedRowIds: string[]) => {
                if (processStore) emitPadUpdated(processStore, processId, { ...pad, editor: 'ai', changedRowIds });
            },
        },
    });
    return { tool };
}
