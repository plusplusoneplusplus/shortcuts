---
"@plusplusoneplusplus/coc-native": minor
"@plusplusoneplusplus/coc": patch
---

Language-server definitions now run in Rust: the built-in presets, the definition schema, file-pattern matching, server selection, project-root discovery, workspace search paths and workspace language detection (`mergeWithBuiltIns`, `validateLanguageServerDefinition(s)`, `matchesPattern`, `selectDefinitionsForFile`, `resolveServerRoot`, `validateSearchPaths`, `buildLanguageServerEnv`, `detectWorkspaceLanguages` and friends in coc-native). Behaviour is unchanged.
