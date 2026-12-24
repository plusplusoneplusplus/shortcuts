/** Client for a project's big tasks split into linked pull requests (ProjectService; served by coc-server only). */
import { Code, ConnectError } from '@connectrpc/connect';
import { ProjectService, type LinkedPlan } from '@plusplusoneplusplus/coc-api';
import { createRpcClient, rpcTargetForBaseUrl } from '../../api/rpc';

const projects = (baseUrl?: string) => createRpcClient(ProjectService, rpcTargetForBaseUrl(baseUrl));

export async function listLinkedPlans(projectId: string, baseUrl?: string): Promise<LinkedPlan[]> {
    try {
        return (await projects(baseUrl).listLinkedPlans({ projectId })).plans;
    } catch (err) {
        // A server without the feature has none.
        if (ConnectError.from(err).code === Code.Unimplemented) return [];
        throw err;
    }
}

export async function retryLinkedPlanPart(projectId: string, planId: string, partId: string, baseUrl?: string): Promise<void> {
    await projects(baseUrl).retryLinkedPlanPart({ projectId, planId, partId });
}

export async function deleteLinkedPlan(projectId: string, planId: string, baseUrl?: string): Promise<void> {
    await projects(baseUrl).deleteLinkedPlan({ projectId, planId });
}
