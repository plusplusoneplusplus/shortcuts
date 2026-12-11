/**
 * Tool names that write or create files, used by conversationScan.ts to
 * collect the files a conversation created (References panel).
 */
export const FILE_WRITE_TOOLS = new Set([
    // Generic create / write
    'create',
    'write_file',
    'create_file',
    // Patch-based create/edit
    'apply_patch',
    // Editor / replacement tools
    'edit_file',
    'edit',
    'str_replace_editor',
    'str_replace_based_edit_tool',
]);
