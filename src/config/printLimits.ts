/** Most copies a customer can order for one file. Printer limits are separate and only lower this. */
export const MAX_COPIES_PER_JOB = 10;

/** Multi-file print limits, per session. Agreed in docs/MULTI_FILE_PRINT_SPEC.md. */
export const MAX_FILES_PER_SESSION = 10;
export const MAX_PAGES_PER_PRINT = 100;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
