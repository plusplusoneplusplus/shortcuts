/** Generated from coc-native's Rust bindings by build:native:core. Do not edit. */

export type ReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export type DeliveryMode = 'immediate' | 'enqueue';

export const KNOWN_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

export interface ModelBillingTokenPricesLongContext {
  contextMax?: number
}

export interface ModelBillingTokenPrices {
  longContext?: ModelBillingTokenPricesLongContext
}

export interface ModelBilling {
  multiplier?: number
  tokenPrices?: ModelBillingTokenPrices
}

export interface ModelPolicy {
  state: string
}

export interface ModelSupports {
  vision: boolean
  reasoningEffort: boolean
  reasoning_effort?: Array<string>
}

export interface ModelLimits {
  max_context_window_tokens: number
  max_prompt_tokens?: number
}

export interface ModelCapabilities {
  family?: string
  supports: ModelSupports
  limits: ModelLimits
}

export interface ModelInfo {
  id: string
  name: string
  capabilities: ModelCapabilities
  policy?: ModelPolicy
  billing?: ModelBilling
  supportedReasoningEfforts?: Array<string>
  defaultReasoningEffort?: string
}

export interface ReasoningModelSupports {
  reasoningEffort?: boolean
  reasoning_effort?: unknown
}

export interface ReasoningModelCapabilities {
  family?: string
  supports?: ReasoningModelSupports
}

export interface ReasoningModelMetadata {
  capabilities?: ReasoningModelCapabilities
  supportedReasoningEfforts?: unknown
}

export interface ResolveReasoningEffortOptions {
  modelId?: string
  requestedEffort?: 'low' | 'medium' | 'high' | 'xhigh'
  model?: ModelInfo
}

export interface ResolvedReasoningSelection {
  modelId?: string
  reasoningEffort?: ReasoningEffort
}
