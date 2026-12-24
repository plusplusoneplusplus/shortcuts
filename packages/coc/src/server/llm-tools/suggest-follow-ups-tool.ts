/** `suggest_follow_ups` tool: three follow-up actions shown under the reply. */

import { nativeTool } from './native-tool';

export const createSuggestFollowUpsTool = () => nativeTool<{ suggestions: string[] }>('suggest_follow_ups', { sync: true, served: true });
