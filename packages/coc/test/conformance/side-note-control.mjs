/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * the real Copilot service on the scripted Copilot CLI, whose path is
 * COC_SIDE_NOTE_CLI, and coc-server is told to start that one too. The CLI
 * writes what it is told to the file COC_SIDE_NOTE_LOG, if that is set.
 */
import { CopilotCliClient } from '../../dist/agents/copilot-cli/client.js';
import { CopilotSDKService } from '../../dist/agents/index.js';
import { agentLaunch } from '../../dist/agents/server-agent-catalog.js';

const cli = process.env.COC_SIDE_NOTE_CLI;
const env = { ...process.env, FAKE_COPILOT_LOG: process.env.COC_SIDE_NOTE_LOG ?? '' };
Object.assign(CopilotSDKService.prototype, {
    isAvailable: async () => ({ available: true, sdkPath: cli }),
    createClient: async () => new CopilotCliClient({ command: process.execPath, args: [cli], env }),
    catalogLaunch: async () => agentLaunch(process.execPath, [cli], env),
});
