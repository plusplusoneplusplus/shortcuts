/**
 * Mock automation extras: moving between USER and REPO, the API trigger
 * token, repo-event status and prompt refinement. The mock has no repo
 * events (source idle, nothing skipped) and no model (refinement tidies
 * whitespace and appends the hint).
 */

import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { randomBytes } from 'node:crypto';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import {
    AutomationActionSchema, AutomationSchema, AutomationSource, AutomationTriggerSchema, RepoEventSourceSchema, type Automation,
    type UpdateAutomationRequest,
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

/** CreateAutomation{validate_only, refine_prompt}: tidies the prompt's whitespace and appends the hint. */
export function mockRefinePrompt(automation: Automation, hint: string): { automation: Automation; rawPrompt: string } {
    const prompt = (automation.action?.prompt ?? '').trim().replace(/\s+/g, ' ');
    if (!prompt) {throw new ConnectError('automation.action.prompt is required', Code.InvalidArgument);}
    const refined = hint.trim() ? `${prompt}\n\n${hint.trim()}` : prompt;
    const draft = clone(AutomationSchema, automation);
    draft.action = automation.action ? clone(AutomationActionSchema, automation.action) : create(AutomationActionSchema);
    draft.action.prompt = refined;
    return { automation: draft, rawPrompt: refined };
}
