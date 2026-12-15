/**
 * Mock automation extras: moving between USER and REPO, the API trigger
 * token, repo-event status and prompt refinement. The mock has no repo
 * events (source idle, nothing skipped) and no model (refinement tidies
 * whitespace and appends the hint).
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { randomBytes } from 'node:crypto';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    AutomationSource, AutomationTriggerSchema, RepoEventSourceSchema, type Automation,
    type RefineAutomationPromptRequest, type UpdateAutomationRequest,
} from '../gen/coc/v1/automation_pb';

export const MOCK_AUTOMATION_EXTRA_PATHS = ['source', 'api_token'];

/** Applies "source" and "api_token"; answers the new token when one was made. */
export function applyAutomationExtras(target: Automation, req: UpdateAutomationRequest): { apiToken: string } {
    const paths = req.updateMask?.paths ?? [];
    let apiToken = '';
    if (paths.includes('source')) {
        const source = req.automation!.source;
        if (source !== AutomationSource.USER && source !== AutomationSource.REPO) {
            throw new ConnectError('source must be USER or REPO', Code.InvalidArgument);
        }
        target.source = source;
    }
    if (paths.includes('api_token')) {
        const on = req.automation!.triggers.some(t => t.kind.case === 'api');
        const rest = target.triggers.filter(t => t.kind.case !== 'api');
        if (on) {
            apiToken = randomBytes(24).toString('base64url');
            target.triggers = [...rest, create(AutomationTriggerSchema, { kind: { case: 'api', value: { createdAt: timestampFromDate(new Date()) } } })];
        } else {
            target.triggers = rest;
        }
    }
    return { apiToken };
}

export function mockEventStatus(include: boolean) {
    return include ? { eventSource: create(RepoEventSourceSchema, { state: 'idle' }), skippedEvents: [] } : {};
}

export function mockRefinePrompt(req: RefineAutomationPromptRequest) {
    if (!!req.projectId === !!req.repoId) {throw new ConnectError('set exactly one of project_id and repo_id', Code.InvalidArgument);}
    const prompt = req.prompt.trim().replace(/\s+/g, ' ');
    if (!prompt) {throw new ConnectError('prompt is required', Code.InvalidArgument);}
    const refined = req.hint.trim() ? `${prompt}\n\n${req.hint.trim()}` : prompt;
    return { prompt: refined, raw: refined };
}
