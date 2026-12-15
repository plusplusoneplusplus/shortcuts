/**
 * Error text, and the interruption reason on the assistant turn, when a
 * provider ended a turn without taking its prompt, also after one automatic
 * retry. The dashboard keys its "Message not delivered" banner and Retry on it.
 */
export const PROMPT_NOT_DELIVERED_REASON =
    'Your message did not reach the agent: the turn ended before it took the message, also after one automatic retry.';
