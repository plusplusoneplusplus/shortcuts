/**
 * `react` tool: the AI adds one emoji reaction to the user message it is
 * answering. The dashboard reads the call from the reply's tool calls and
 * shows the emoji under the user's bubble, so nothing else is stored.
 */

import { nativeTool } from './native-tool';

export const createReactTool = () => nativeTool<{ emoji: string }>('react', { sync: true, served: true });
