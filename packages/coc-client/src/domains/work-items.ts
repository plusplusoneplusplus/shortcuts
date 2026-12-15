import type {
  CreateWorkItemFromChatRequest,
  CreateWorkItemRequest,
  ConvertWorkItemTrackerResponse,
  ApplyWorkItemAiDraftRequest,
  ApplyWorkItemAiDraftResponse,
  ExecuteWorkItemRequest,
  ExecuteWorkItemResponse,
  ImportFromAzureBoardsRequest,
  ImportFromGitHubRequest,
  ImproveWorkItemAiDraftRequest,
  NewWorkItemAiDraftRequest,
  RequestWorkItemChangesRequest,
  RequestWorkItemChangesResponse,
  ResolveWorkItemCommentsRequest,
  SubmitWorkItemPullRequestRequest,
  SubmitWorkItemPullRequestResponse,
  StartWorkItemAiReviewRequest,
  StartWorkItemAiReviewResponse,
  WorkItemSyncProvider,
  WorkItemSyncStatusResponse,
  UpdateWorkItemRequest,
  WorkItem,
  WorkItemChatBinding,
  WorkItemChatFreshResponse,
  WorkItemAiGenerationResponse,
  WorkItemFilter,
  WorkItemGroupedResponse,
  WorkItemListResponse,
  WorkItemPlanRefineRequest,
  WorkItemPlanRefineResponse,
  WorkItemPlanRestoreRequest,
  WorkItemPlanRestoreResponse,
  WorkItemPlanVersion,
  WorkItemPlanVersionComparison,
  WorkItemTreeFilter,
  WorkItemTreeResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
import type { CocRequestOptions } from '../types';

/**
 * The work item operations the dashboard uses, in their REST-era shapes. They
 * are served by the Connect `WorkItemService`; the dashboard's
 * `workItemsApi(client)` (coc-api `createWorkItemsFacade`) implements this.
 * There are no work item REST routes.
 */
export interface WorkItemOriginScopeOptions {
  /** The checkout an origin-scoped call runs against. Read-only calls can omit it. */
  workspaceId?: string;
}

export interface WorkItemConcreteWorkspaceOptions extends WorkItemOriginScopeOptions {
  workspaceId: string;
}

export interface WorkItemsApi {
  listForOrigin(originId: string, filter?: WorkItemFilter, options?: WorkItemOriginScopeOptions): Promise<WorkItemListResponse>;
  groupedForOrigin(originId: string, filter?: Omit<WorkItemFilter, 'status' | 'offset'>, options?: WorkItemOriginScopeOptions): Promise<WorkItemGroupedResponse>;
  treeForOrigin(originId: string, filter?: WorkItemTreeFilter, options?: WorkItemOriginScopeOptions): Promise<WorkItemTreeResponse>;
  syncStatusForOrigin(originId: string, options: WorkItemConcreteWorkspaceOptions, provider?: WorkItemSyncProvider): Promise<WorkItemSyncStatusResponse>;
  getForOrigin(originId: string, workItemId: string, options?: WorkItemOriginScopeOptions): Promise<WorkItem>;
  createForOrigin(originId: string, request: CreateWorkItemRequest, options?: WorkItemOriginScopeOptions): Promise<WorkItem>;
  createFromChat(workspaceId: string, request: CreateWorkItemFromChatRequest): Promise<WorkItem>;
  importFromGitHubForOrigin(originId: string, request: ImportFromGitHubRequest, options: WorkItemConcreteWorkspaceOptions): Promise<WorkItem>;
  importFromAzureBoardsForOrigin(originId: string, request: ImportFromAzureBoardsRequest, options: WorkItemConcreteWorkspaceOptions): Promise<WorkItem>;
  updateForOrigin(originId: string, workItemId: string, request: UpdateWorkItemRequest, options?: WorkItemOriginScopeOptions): Promise<WorkItem>;
  updateStatusForOrigin(originId: string, workItemId: string, status: string, request?: Pick<UpdateWorkItemRequest, 'completedAt'>, options?: WorkItemOriginScopeOptions): Promise<WorkItem>;
  deleteForOrigin(originId: string, workItemId: string, options?: WorkItemOriginScopeOptions): Promise<void>;
  pinForOrigin(originId: string, workItemId: string, pinned: boolean, options?: WorkItemOriginScopeOptions): Promise<WorkItem>;
  archiveForOrigin(originId: string, workItemId: string, archived: boolean, options?: WorkItemOriginScopeOptions): Promise<WorkItem>;
  executeForOrigin(originId: string, workItemId: string, request?: ExecuteWorkItemRequest, options?: WorkItemOriginScopeOptions): Promise<ExecuteWorkItemResponse>;
  requestChangesForOrigin(originId: string, workItemId: string, request: RequestWorkItemChangesRequest, options?: WorkItemOriginScopeOptions): Promise<RequestWorkItemChangesResponse>;
  submitPullRequestForOrigin(originId: string, workItemId: string, request?: SubmitWorkItemPullRequestRequest, options?: WorkItemOriginScopeOptions): Promise<SubmitWorkItemPullRequestResponse>;
  startAiReviewForOrigin(originId: string, workItemId: string, request?: StartWorkItemAiReviewRequest, options?: WorkItemOriginScopeOptions): Promise<StartWorkItemAiReviewResponse>;
  resolveCommentsForOrigin(originId: string, workItemId: string, request: ResolveWorkItemCommentsRequest, options?: WorkItemOriginScopeOptions): Promise<ExecuteWorkItemResponse>;
  refinePlanForOrigin(originId: string, workItemId: string, request?: WorkItemPlanRefineRequest, options?: WorkItemOriginScopeOptions): Promise<WorkItemPlanRefineResponse>;
  planVersionsForOrigin(originId: string, workItemId: string, options?: WorkItemOriginScopeOptions): Promise<WorkItemPlanVersion[]>;
  getPlanVersionForOrigin(originId: string, workItemId: string, version: number, options?: WorkItemOriginScopeOptions): Promise<WorkItemPlanVersion>;
  comparePlanVersionsForOrigin(originId: string, workItemId: string, baseVersion: number, targetVersion: number, options?: WorkItemOriginScopeOptions): Promise<WorkItemPlanVersionComparison>;
  restorePlanVersionForOrigin(originId: string, workItemId: string, version: number, request?: WorkItemPlanRestoreRequest, options?: WorkItemOriginScopeOptions): Promise<WorkItemPlanRestoreResponse>;
  convertLocalEpicToGitHubForOrigin(originId: string, workItemId: string, options: WorkItemConcreteWorkspaceOptions): Promise<ConvertWorkItemTrackerResponse>;
  convertGitHubEpicToLocalForOrigin(originId: string, workItemId: string, options: WorkItemConcreteWorkspaceOptions): Promise<ConvertWorkItemTrackerResponse>;
  aiDraftForOrigin(originId: string, request: NewWorkItemAiDraftRequest, options: WorkItemConcreteWorkspaceOptions): Promise<WorkItemAiGenerationResponse>;
  aiImproveForOrigin(originId: string, workItemId: string, request: ImproveWorkItemAiDraftRequest, options: WorkItemConcreteWorkspaceOptions): Promise<WorkItemAiGenerationResponse>;
  applyAiDraftForOrigin(originId: string, workItemId: string, request: ApplyWorkItemAiDraftRequest, originOptions: WorkItemConcreteWorkspaceOptions, options?: Pick<CocRequestOptions, 'signal'>): Promise<ApplyWorkItemAiDraftResponse>;
  getChatBindingForOrigin(originId: string, workItemId: string): Promise<WorkItemChatBinding>;
  createChatBindingForOrigin(originId: string, workItemId: string, taskId: string): Promise<WorkItemChatBinding>;
  deleteChatBindingForOrigin(originId: string, workItemId: string): Promise<void>;
  startFreshChatForOrigin(originId: string, workItemId: string, workspaceId: string): Promise<WorkItemChatFreshResponse>;
}
