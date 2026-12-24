/**
 * `propose_linked_pull_requests`: the project chat proposes to split one large task into pull requests that build on
 * each other. It posts a decision card; what the user starts there is stored and carried out by `coc-server`
 * (`rust/server/src/services/linked_plans.rs`), so the tool is only offered where that runs the agents' tools.
 */

import * as path from 'path';
import { storeOwner } from '@plusplusoneplusplus/coc-native';
import type { Tool } from '../../agents';
import { CONFIG_FILE_NAME, resolveConfig } from '../../config';
import { nativeTool } from './native-tool';

export function linkedPullRequestTools(deps: { dataDir: string; projectId: string; processId: string }): Tool<any>[] {
    const { dataDir, projectId, processId } = deps;
    if (storeOwner('agent_tools') !== 'server' || !resolveConfig(path.join(dataDir, CONFIG_FILE_NAME)).features.linkedPullRequests) {return [];}
    return [nativeTool('propose_linked_pull_requests', { served: true, context: () => ({ projectId, processId }) })];
}
