/**
 * `move_thread`: the project chat moves a thread to another server when the user asks. `coc-server` carries the move out
 * (`rust/server/src/services/thread_moves.rs`), so the tool is only offered where that runs the agents' tools.
 */

import * as path from 'path';
import { storeOwner } from '@plusplusoneplusplus/coc-native';
import type { Tool } from '../../agents';
import { CONFIG_FILE_NAME, resolveConfig } from '../../config';
import { nativeTool } from './native-tool';

export function moveThreadTools(deps: { dataDir: string; projectId: string; processId: string }): Tool<any>[] {
    const { dataDir, projectId, processId } = deps;
    if (storeOwner('agent_tools') !== 'server' || !resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).features.moveThreads) {return [];}
    return [nativeTool('move_thread', { served: true, context: () => ({ projectId, processId }) })];
}
