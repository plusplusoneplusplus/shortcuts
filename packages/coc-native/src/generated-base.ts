/** Generated from coc-base and the Rust N-API bindings by build:native:core. Do not edit. */

import { loadNativeBase } from './base';
import type * as Bindings from './native-bindings';

export const ErrorCode = {
    CANCELLED: "CANCELLED",
    TIMEOUT: "TIMEOUT",
    RETRY_EXHAUSTED: "RETRY_EXHAUSTED",
    AI_INVOCATION_FAILED: "AI_INVOCATION_FAILED",
    AI_RESPONSE_PARSE_FAILED: "AI_RESPONSE_PARSE_FAILED",
    AI_POOL_EXHAUSTED: "AI_POOL_EXHAUSTED",
    PIPELINE_EXECUTION_FAILED: "PIPELINE_EXECUTION_FAILED",
    PIPELINE_FILTER_FAILED: "PIPELINE_FILTER_FAILED",
    PIPELINE_INPUT_INVALID: "PIPELINE_INPUT_INVALID",
    PIPELINE_CONFIG_INVALID: "PIPELINE_CONFIG_INVALID",
    MAP_REDUCE_SPLIT_FAILED: "MAP_REDUCE_SPLIT_FAILED",
    MAP_REDUCE_MAP_FAILED: "MAP_REDUCE_MAP_FAILED",
    MAP_REDUCE_REDUCE_FAILED: "MAP_REDUCE_REDUCE_FAILED",
    QUEUE_TASK_TIMEOUT: "QUEUE_TASK_TIMEOUT",
    QUEUE_TASK_FAILED: "QUEUE_TASK_FAILED",
    QUEUE_NOT_RUNNING: "QUEUE_NOT_RUNNING",
    CSV_PARSE_ERROR: "CSV_PARSE_ERROR",
    TEMPLATE_ERROR: "TEMPLATE_ERROR",
    MISSING_VARIABLE: "MISSING_VARIABLE",
    PROMPT_RESOLUTION_FAILED: "PROMPT_RESOLUTION_FAILED",
    SKILL_RESOLUTION_FAILED: "SKILL_RESOLUTION_FAILED",
    INPUT_GENERATION_FAILED: "INPUT_GENERATION_FAILED",
    FILE_NOT_FOUND: "FILE_NOT_FOUND",
    PERMISSION_DENIED: "PERMISSION_DENIED",
    FILE_SYSTEM_ERROR: "FILE_SYSTEM_ERROR",
    UNKNOWN: "UNKNOWN",
} as const;

export type ErrorCodeType = typeof ErrorCode[keyof typeof ErrorCode];

export const WorkflowErrorCode = {
    WORKFLOW_EMPTY: "WORKFLOW_EMPTY",
    UNKNOWN_NODE_REF: "UNKNOWN_NODE_REF",
    CYCLE_DETECTED: "CYCLE_DETECTED",
    MISSING_PROMPT: "MISSING_PROMPT",
    MISSING_RULE: "MISSING_RULE",
    MISSING_STRATEGY: "MISSING_STRATEGY",
    MISSING_COMMAND: "MISSING_COMMAND",
    MERGE_NEEDS_MULTIPLE_PARENTS: "MERGE_NEEDS_MULTIPLE_PARENTS",
    SCRIPT_INVALID_OUTPUT: "SCRIPT_INVALID_OUTPUT",
    SCRIPT_NONZERO_EXIT: "SCRIPT_NONZERO_EXIT",
} as const;

export type WorkflowErrorCodeType = typeof WorkflowErrorCode[keyof typeof WorkflowErrorCode];

export type WindowsExecutionContext = Bindings.WindowsExecutionContext;
export type WslExecutionContext = Bindings.WslExecutionContext;
export type WslUncPath = Bindings.WslUncPath;
export type WorkspaceExecutionContext = WindowsExecutionContext | WslExecutionContext;

export const toForwardSlashes: typeof Bindings.toForwardSlashes = (...args) => loadNativeBase().toForwardSlashes(...args);

export const isWindowsDrivePath: typeof Bindings.isWindowsDrivePath = (...args) => loadNativeBase().isWindowsDrivePath(...args);

export const isLinuxAbsolutePath: typeof Bindings.isLinuxAbsolutePath = (...args) => loadNativeBase().isLinuxAbsolutePath(...args);

export const isWslUncPath: typeof Bindings.isWslUncPath = (...args) => loadNativeBase().isWslUncPath(...args);

export const getWslUncRoot: typeof Bindings.getWslUncRoot = (...args) => loadNativeBase().getWslUncRoot(...args);

export const parseWslUncPath: typeof Bindings.parseWslUncPath = (...args) => loadNativeBase().parseWslUncPath(...args);

export const trimTrailingPathSeparators: typeof Bindings.trimTrailingPathSeparators = (...args) => loadNativeBase().trimTrailingPathSeparators(...args);

export const windowsPathToWslPath: typeof Bindings.windowsPathToWslPath = (...args) => loadNativeBase().windowsPathToWslPath(...args);

export const toNativePath: typeof Bindings.toNativePath = (...args) => loadNativeBase().toNativePath(...args);

export const toWslUncPath: typeof Bindings.toWslUncPath = (...args) => loadNativeBase().toWslUncPath(...args);

export const mapSystemErrorCode: typeof Bindings.mapSystemErrorCode = (...args) => loadNativeBase().mapSystemErrorCode(...args);

export const resolveWorkspaceExecutionContext: typeof Bindings.resolveWorkspaceExecutionContext = (...args) => loadNativeBase().resolveWorkspaceExecutionContext(...args);

export const translatePathForExecution: typeof Bindings.translatePathForExecution = (...args) => loadNativeBase().translatePathForExecution(...args);

export const translatePathForHostFilesystem: typeof Bindings.translatePathForHostFilesystem = (...args) => loadNativeBase().translatePathForHostFilesystem(...args);

export const resolvePathInExecutionContext: typeof Bindings.resolvePathInExecutionContext = (...args) => loadNativeBase().resolvePathInExecutionContext(...args);

export const resolvePathForHostFilesystem: typeof Bindings.resolvePathForHostFilesystem = (...args) => loadNativeBase().resolvePathForHostFilesystem(...args);

export const normalizeExecutionPath: typeof Bindings.normalizeExecutionPath = (...args) => loadNativeBase().normalizeExecutionPath(...args);

export const isWithinDirectory: typeof Bindings.isWithinDirectory = (...args) => loadNativeBase().isWithinDirectory(...args);

export const buildWslCommandArgs: typeof Bindings.buildWslCommandArgs = (...args) => loadNativeBase().buildWslCommandArgs(...args);

export const normalizeWslExecutionPath: typeof Bindings.normalizeWslExecutionPath = (...args) => loadNativeBase().normalizeWslExecutionPath(...args);

export const getWslExecutablePath: typeof Bindings.getWslExecutablePath = (...args) => loadNativeBase().getWslExecutablePath(...args);

export const getDefaultWslDistro: typeof Bindings.getDefaultWslDistro = (...args) => loadNativeBase().getDefaultWslDistro(...args);

export const clearWorkspaceExecutionCaches: typeof Bindings.clearWorkspaceExecutionCaches = (...args) => loadNativeBase().clearWorkspaceExecutionCaches(...args);

export const getDefaultWslDistroAsync: typeof Bindings.getDefaultWslDistroAsync = (...args) => loadNativeBase().getDefaultWslDistroAsync(...args);

export const warmWslDistroCache: typeof Bindings.warmWslDistroCache = (...args) => loadNativeBase().warmWslDistroCache(...args);

export const resolveWorkspaceExecutionContextAsync: typeof Bindings.resolveWorkspaceExecutionContextAsync = (...args) => loadNativeBase().resolveWorkspaceExecutionContextAsync(...args);

export const translatePathForHostFilesystemAsync: typeof Bindings.translatePathForHostFilesystemAsync = (...args) => loadNativeBase().translatePathForHostFilesystemAsync(...args);

export const resolvePathForHostFilesystemAsync: typeof Bindings.resolvePathForHostFilesystemAsync = (...args) => loadNativeBase().resolvePathForHostFilesystemAsync(...args);

export const normalizeExecutionPathAsync: typeof Bindings.normalizeExecutionPathAsync = (...args) => loadNativeBase().normalizeExecutionPathAsync(...args);

export const isWslExecutionContext: typeof Bindings.isWslExecutionContext = (context): context is WslExecutionContext => loadNativeBase().isWslExecutionContext(context);

export const isWslPath: typeof Bindings.isWslPath = (...args) => loadNativeBase().isWslPath(...args);
