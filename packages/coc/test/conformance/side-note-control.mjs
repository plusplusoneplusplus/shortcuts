/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * a made-up AI model for Quick Ask. Appends what it is asked, one JSON line
 * each, to the file COC_SIDE_NOTE_LOG; `GATE` in a prompt makes it wait until
 * that file's `.open` neighbour exists.
 */
import * as fs from 'node:fs';
import { sdkServiceRegistry } from '../../dist/agents/index.js';

const file = process.env.COC_SIDE_NOTE_LOG;

async function answer(prompt, asked) {
    fs.appendFileSync(file, `${JSON.stringify({ prompt, ...asked })}\n`);
    while (prompt.includes('GATE') && !fs.existsSync(`${file}.open`)) {await new Promise(resolve => setTimeout(resolve, 20));}
    if (prompt.includes('NO MODEL')) {throw new Error('gone');}
    if (prompt.includes('NO ANSWER')) {return { success: false, error: 'The model said no' };}
    return { success: true, text: prompt.includes('EMPTY ANSWER') ? '' : 'Because "so" \u2028 😀' };
}

sdkServiceRegistry.getOrThrow = () => ({
    async transform(prompt, { model }) {
        const result = await answer(prompt, { model });
        return model === 'no-binding' ? { success: false, error: 'no binding', errorCode: 'DIRECT_UNSUPPORTED_MODEL' } : result;
    },
    async sendMessage({ prompt, model, attachments }) {
        const images = attachments.map(({ path, displayName }) => ({ displayName, bytes: fs.readFileSync(path, 'base64') }));
        const { text, ...result } = await answer(prompt, { model, images });
        return { ...result, response: text };
    },
});
