/**
 * The Copilot CLI wire types CoC reads, kept loose: the CLI's session-event
 * schema (`schemas/session-events.schema.json` in the runtime package) is the
 * full contract; CoC narrows on `kind` / `type` and reads the fields it uses.
 */

/** A `permission.requested` event's `permissionRequest`. */
export interface PermissionRequest {
    /** `shell`, `write`, `read`, `mcp`, `url`, `memory`, `custom-tool`, `hook`, ... */
    kind: string;
    toolCallId?: string;
    readonly managedApprovalRequired?: boolean;
    [field: string]: any;
}

/** A permission decision; `no-result` leaves the prompt to someone else. */
export type PermissionRequestResult =
    | { kind: 'approve-once' }
    | { kind: 'approve-for-session'; [field: string]: unknown }
    | { kind: 'approve-for-location'; [field: string]: unknown }
    | { kind: 'reject'; feedback?: string }
    | { kind: 'user-not-available' }
    | { kind: 'no-result' };

/** A decision with who made it (`permission.completed.decisionSource`). */
export interface AttributedPermissionResult {
    kind: 'attributed';
    result: PermissionRequestResult;
    decisionContext: unknown;
}

export interface PermissionHandlerInvocation {
    sessionId: string;
    managedSettingsEnabled?: boolean;
    promptRequest?: unknown;
    assistedApprovalAssessment?: unknown;
    programToolCallId?: string;
}

export type PermissionHandler = (
    request: PermissionRequest,
    invocation: PermissionHandlerInvocation,
) => Promise<PermissionRequestResult | AttributedPermissionResult> | PermissionRequestResult | AttributedPermissionResult;

/** One `session.event` (`{ type, data, id, agentId, ... }`). */
export interface SessionEvent {
    type: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: any;
    id?: string;
    agentId?: string;
    ephemeral?: boolean;
    timestamp?: string;
    parentId?: string | null;
}

export interface AssistantMessageEvent extends SessionEvent {
    type: 'assistant.message';
    data: { content: string; messageId?: string; toolRequests?: Array<{ name: string; [field: string]: unknown }>; [field: string]: unknown };
}

/** An `mcp.oauth_required` event's data, answered by the MCP auth handler. */
export interface McpAuthRequest {
    requestId: string;
    serverName: string;
    serverUrl: string;
    runtimeRefreshSupported?: boolean;
    [field: string]: unknown;
}

export type McpAuthResult = { kind: 'cancelled' } | { kind: 'runtimeRefresh' } | { accessToken: string; [field: string]: unknown } | undefined;
export type McpAuthHandler = (request: McpAuthRequest, invocation: { sessionId: string }) => McpAuthResult | Promise<McpAuthResult>;

export interface UserInputRequest {
    question: string;
    choices?: string[];
    allowFreeform?: boolean;
    requestId?: string;
}
export type UserInputHandler = (request: UserInputRequest, invocation: { sessionId: string }) => unknown;
