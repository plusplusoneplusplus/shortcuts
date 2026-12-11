import { defineTool, type Tool, type ToolInvocation } from '@plusplusoneplusplus/coc-agent-sdk';
import { resolveOwnerCanvasExtensions } from '../canvas-extensions/generated-packages';
import type { CanvasExtensionInstanceDeps } from '../canvas-extensions/instance-service';

/**
 * Tools that Copilot extensions register with `joinSession({ tools })`, offered to the owning
 * conversation's model like the CLI offers them to its session. Calls go to the extension
 * process through the CLI's `external_tool.requested` protocol. A name that collides with a
 * CoC tool or an earlier extension tool is skipped, never overridden.
 */
export async function createExtensionSessionTools(
    deps: Omit<CanvasExtensionInstanceDeps, 'canvasStore' | 'notifier'>,
    reservedNames: ReadonlySet<string>,
    log: (message: string) => void,
): Promise<Tool<unknown>[]> {
    if (!deps.config().canvasExtensions?.enabled) return [];
    const owner = { workspaceId: deps.workspaceId, processId: deps.processId };
    const extensions = await resolveOwnerCanvasExtensions({
        config: deps.config(), store: deps.processStore, dataDir: deps.dataDir, ...owner,
    });
    if (!extensions.length) return [];
    const taken = new Set(reservedNames);
    const tools: Tool<unknown>[] = [];
    for (const { extension, tools: declared } of await deps.hosts.sessionRegistrations(owner, extensions)) {
        for (const tool of declared) {
            if (taken.has(tool.name)) {
                log(`Canvas extension ${extension.extensionKey} tool ${tool.name} conflicts with an existing tool and was skipped`);
                continue;
            }
            taken.add(tool.name);
            tools.push(defineTool<Record<string, unknown>>(tool.name, {
                description: tool.description ?? `Tool from the ${extension.name} Copilot extension.`,
                parameters: tool.parameters ?? { type: 'object', properties: {} },
                skipPermission: true,
                handler: async (args, invocation: ToolInvocation) => {
                    try {
                        const result = await deps.hosts.callTool(owner, extension, {
                            name: tool.name, arguments: args && typeof args === 'object' ? args : {}, toolCallId: invocation.toolCallId,
                        }, invocation.signal);
                        return result;
                    } catch (error) {
                        return { resultType: 'failure', textResultForLlm: error instanceof Error ? error.message : String(error) };
                    }
                },
            }) as Tool<unknown>);
        }
    }
    return tools;
}
