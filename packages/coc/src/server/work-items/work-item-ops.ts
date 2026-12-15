/**
 * Every work item operation WorkItemService calls, as one object of plain
 * functions. Each family lives in its own module; this only merges them.
 *
 * Ops throw {@link APIError}s (400/403/404/409/…) for bad input and missing
 * items; WorkItemService turns them into ConnectErrors.
 */

import type { WorkItemAiOps } from './work-item-ai-ops';
import type { WorkItemChangesOps } from './work-item-changes-ops';
import type { WorkItemChatBindingOps } from './work-item-chat-binding-ops';
import type { WorkItemCrudOps } from './work-item-crud-ops';
import type { WorkItemExecutionOps } from './work-item-execution-ops';
import type { WorkItemPlanOps } from './work-item-plan-ops';
import type { WorkItemSyncOps } from './work-item-sync-ops';
import type { WorkItemTreeOps } from './work-item-tree-ops';

export type { WorkItemOpScope } from './work-item-scope';

export type WorkItemOps =
    & WorkItemCrudOps
    & WorkItemTreeOps
    & WorkItemSyncOps
    & WorkItemPlanOps
    & WorkItemExecutionOps
    & WorkItemChangesOps
    & WorkItemAiOps
    & WorkItemChatBindingOps;
