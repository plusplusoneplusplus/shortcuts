/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * a made-up AI model for Quick Ask. Appends what it is asked, one JSON line
 * each, to the file COC_SIDE_NOTE_LOG; `GATE` in a prompt makes it wait until
 * that file's `.open` neighbour exists.
 *
 * With COC_SIDE_NOTE_CLI, the path of the scripted Copilot CLI, the real
 * Copilot service runs on that instead, and coc-server is told to start it; the
 * CLI writes what it is told to the same file.
 */
import * as fs from 'node:fs';
import { CopilotCliClient } from '../../dist/agents/copilot-cli/client.js';
import { CopilotSDKService, sdkServiceRegistry } from '../../dist/agents/index.js';
import { agentLaunch } from '../../dist/agents/server-agent-catalog.js';

const file = process.env.COC_SIDE_NOTE_LOG;

async function answer(prompt, asked) {
    fs.appendFileSync(file, `${JSON.stringify({ prompt, ...asked })}\n`);
    while (prompt.includes('GATE') && !fs.existsSync(`${file}.open`)) {await new Promise(resolve => setTimeout(resolve, 20));}
    if (prompt.includes('NO MODEL')) {throw new Error('gone');}
    if (prompt.includes('NO ANSWER')) {return { success: false, error: 'The model said no' };}
    return { success: true, text: prompt.includes('EMPTY ANSWER') ? '' : 'Because "so" \u2028 😀' };
}

const cli = process.env.COC_SIDE_NOTE_CLI;
if (cli) {
    const env = { ...process.env, FAKE_COPILOT_LOG: file };
    Object.assign(CopilotSDKService.prototype, {
        isAvailable: async () => ({ available: true, sdkPath: cli }),
        createClient: async () => new CopilotCliClient({ command: process.execPath, args: [cli], env }),
        catalogLaunch: async () => agentLaunch(process.execPath, [cli], env),
    });
} else {sdkServiceRegistry.getOrThrow = () => ({
    async transform(prompt, { model }) {
        const result = await answer(prompt, { model });
        return model === 'no-binding' ? { success: false, error: 'no binding', errorCode: 'DIRECT_UNSUPPORTED_MODEL' } : result;
    },
    async sendMessage({ prompt, model, attachments }) {
        const images = attachments.map(({ path, displayName }) => ({ displayName, bytes: fs.readFileSync(path, 'base64') }));
        const { text, ...result } = await answer(prompt, { model, images });
        return { ...result, response: text };
    },
});}
