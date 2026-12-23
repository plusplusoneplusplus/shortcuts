/**
 * Loaded into the Node server that coc-server starts (`NODE_OPTIONS=--import`):
 * a made-up AI model, and a queue that only writes down what it is given, so
 * tests can compare what comments ask of both. Appends one JSON line for each
 * to the file COC_COMMENT_AI_LOG.
 */
import * as fs from 'node:fs';
import { TaskQueueManager } from '@plusplusoneplusplus/forge';
import { sdkServiceRegistry } from '../../dist/agents/index.js';

const log = entry => fs.appendFileSync(process.env.COC_COMMENT_AI_LOG, `${JSON.stringify(entry)}\n`);

TaskQueueManager.prototype.enqueue = function (input) {
    log({ enqueue: input });
    if (JSON.stringify(input).includes('FULL QUEUE')) {throw new Error('full');}
    return 'task-1';
};

sdkServiceRegistry.getOrThrow = () => ({
    async transform(prompt) {
        log({ prompt });
        if (prompt.includes('NO MODEL')) {throw new Error('gone');}
        if (prompt.includes('NO ANSWER')) {return { success: false, error: 'The model said no' };}
        return { success: true, text: prompt.includes('EMPTY ANSWER') ? '' : 'Because "so" \u2028 😀' };
    },
});
