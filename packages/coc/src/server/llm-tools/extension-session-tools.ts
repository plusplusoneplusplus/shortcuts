import { defineTool, type Tool, type ToolInvocation } from '../../agents';
import { FrontCanvasExtensions } from '../canvas-extensions/front-canvas-extensions';
import { resolveOwnerCanvasExtensions } from '../canvas-extensions/generated-packages';
import type { CanvasExtensionInstanceDeps, CanvasExtensionRuntime } from '../canvas-extensions/instance-service';

interface ToolRequest { name: string; arguments: Record<string, unknown>; toolCallId: string }

/**
 * Tools that Copilot extensions register with `joinSession({ tools })`, offered to the owning
 * conversation's model like the CLI offers them to its session. Calls go to the extension
 * process through the CLI's `external_tool.requested` protocol. A name that collides with a
 * CoC tool or an earlier extension tool is skipped, never overridden.
 */
export async function createExtensionSessionTools(
    deps: Omit<CanvasExtensionInstanceDeps, 'canvasStore' | 'notifier' | 'hosts'> & Pick<CanvasExtensionRuntime, 'hosts'>,
    reservedNames: ReadonlySet<string>,
    log: (message: string) => void,
): Promise<Tool<unknown>[]> {
    if (!deps.config().canvasExtensions?.enabled) return [];
    const owner = { workspaceId: deps.workspaceId, processId: deps.processId };
    const { hosts } = deps;
    const front = hosts instanceof FrontCanvasExtensions ? hosts : undefined;
    const session = hosts instanceof FrontCanvasExtensions
        ? (await hosts.session(owner)).map(item => ({ ...item, call: (request: ToolRequest, signal?: AbortSignal) => hosts.callTool(owner, item.extension, request, signal) }))
        : (await hosts.sessionRegistrations(owner, await resolveOwnerCanvasExtensions({
            config: deps.config(), store: deps.processStore, dataDir: deps.dataDir, ...owner,
        }))).map(item => ({ ...item, call: (request: ToolRequest, signal?: AbortSignal) => hosts.callTool(owner, item.extension, request, signal) }));
    const taken = new Set(reservedNames);
    const tools: Tool<unknown>[] = [];
    for (const { extension, tools: declared, call } of session) {
        for (const tool of declared) {
            if (taken.has(tool.name)) {
                log(`Canvas extension ${extension.extensionKey} tool ${tool.name} conflicts with an existing tool and was skipped`);
                continue;
            }
            taken.add(tool.name);
            const offered = defineTool<Record<string, unknown>>(tool.name, {
                description: tool.description ?? `Tool from the ${extension.name} Copilot extension.`,
                parameters: tool.parameters ?? { type: 'object', properties: {} },
                skipPermission: true,
                handler: async (args, invocation: ToolInvocation) => {
                    try {
                        return await call({
                            name: tool.name, arguments: args && typeof args === 'object' ? args : {}, toolCallId: invocation.toolCallId,
                        }, invocation.signal);
                    } catch (error) {
                        return { resultType: 'failure', textResultForLlm: error instanceof Error ? error.message : String(error) };
                    }
                },
            }) as Tool<unknown>;
            tools.push(front ? front.served(owner, extension.extensionKey, offered) : offered);
        }
    }
    return tools;
}
