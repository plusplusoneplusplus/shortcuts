/** `coc`'s exit codes, in a module of their own so the entry point can use them without loading the CLI. */
export const EXIT_CODES = {
    SUCCESS: 0,
    EXECUTION_ERROR: 1,
    CONFIG_ERROR: 2,
    AI_UNAVAILABLE: 3,
    RESTART_REQUESTED: 75,
    CANCELLED: 130,
} as const;
