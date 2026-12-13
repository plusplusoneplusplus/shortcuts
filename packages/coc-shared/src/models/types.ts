/**
 * Reasoning effort level for models that support extended thinking.
 */
export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

/**
 * Controls when a message is dispatched to the agent session.
 * - `immediate` (default): send as soon as the caller invokes the method.
 * - `enqueue`: add to an ordered queue; dispatched when the session is idle.
 */
export type DeliveryMode = 'immediate' | 'enqueue';
