/** Wire shape of the Copilot SDK `CurrentToolMetadata`, which the SDK does not export. */
export interface CanvasToolMetadata {
    name: string;
    description: string;
    mcpServerName?: string;
    mcpToolName?: string;
    input_schema?: Record<string, unknown> | boolean;
}

/** Wire shape of `session.tools.getCurrentMetadata`. The owner catalog lists executable tools. */
export interface CanvasToolMetadataResult {
    tools: CanvasToolMetadata[] | null;
}
