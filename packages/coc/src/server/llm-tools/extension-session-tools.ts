import { defineTool, type Tool, type ToolInvocation } from '../../agents';
import type { CanvasExtensionRuntime } from '../canvas-extensions/front-canvas-extensions';
import type { CanvasExtensionOwner } from '../canvas-extensions/host-callbacks';

/**
 * Tools that Copilot extensions register with `joinSession({ tools })`, offered to the owning
 * conversation's model like the CLI offers them to its session. Calls go to the extension
 * process through the CLI's `external_tool.requested` protocol. A name that collides with a
 * CoC tool or an earlier extension tool is skipped, never overridden.
 */
export async function createExtensionSessionTools(
    { config, hosts, ...owner }: CanvasExtensionOwner & Pick<CanvasExtensionRuntime, 'config' | 'hosts'>,
    reservedNames: ReadonlySet<string>,
    log: (message: string) => void,
): Promise<Tool<unknown>[]> {
    if (!config().canvasExtensions?.enabled) return [];
    const taken = new Set(reservedNames);
    const tools: Tool<unknown>[] = [];
    for (const { extension, tools: declared } of await hosts.session(owner)) {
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
                        return await hosts.callTool(owner, extension, {
                            name: tool.name, arguments: args && typeof args === 'object' ? args : {},
                        }, invocation.signal);
                    } catch (error) {
                        return { resultType: 'failure', textResultForLlm: error instanceof Error ? error.message : String(error) };
                    }
                },
            }) as Tool<unknown>;
            tools.push(hosts.served(owner, extension.extensionKey, offered));
        }
    }
    return tools;
}
