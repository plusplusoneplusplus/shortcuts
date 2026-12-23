/**
 * coc-llm-tools-mcp — standalone stdio MCP bridge for CoC LLM tools.
 *
 * Spawned as a child process by the MCP client of a provider that has no HTTP
 * MCP support. Speaks MCP over stdio (newline-delimited JSON-RPC 2.0, logs on
 * stderr) and proxies `tools/list` / `tools/call` to the parent CoC process's
 * {@link CocToolBridgeServer}, identified by the env vars
 * `COC_LLM_TOOLS_ENDPOINT` and `COC_LLM_TOOLS_TOKEN`. The loop runs natively
 * (coc-native `rust/core/src/mcp_bridge/stdio.rs`).
 */

import { runCocToolStdioBridge } from '@plusplusoneplusplus/coc-native';
import { COC_LLM_TOOLS_ENDPOINT_ENV, COC_LLM_TOOLS_TOKEN_ENV } from './mcp-config';

/** Entry point when run as a child process. */
async function main(): Promise<void> {
    const endpoint = process.env[COC_LLM_TOOLS_ENDPOINT_ENV];
    const token = process.env[COC_LLM_TOOLS_TOKEN_ENV];
    if (!endpoint || !token) {
        throw new Error(`missing ${COC_LLM_TOOLS_ENDPOINT_ENV}/${COC_LLM_TOOLS_TOKEN_ENV}; exiting`);
    }
    await runCocToolStdioBridge(endpoint, token);
}

if (require.main === module) {
    main().catch((error: Error) => {
        process.stderr.write(`[coc-llm-tools] ${error.message}\n`);
        process.exitCode = 1;
    });
}
