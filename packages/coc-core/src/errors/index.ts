// Error codes
export {
    ErrorCode,
    ErrorCodeType,
    mapSystemErrorCode,
} from './generated-codes';

// Core error class and utilities
export {
    PipelineCoreError,
    ErrorMetadata,
    isPipelineCoreError,
    toPipelineCoreError,
    wrapError,
    getErrorCauseMessage,
    logError,
} from './pipeline-core-error';
