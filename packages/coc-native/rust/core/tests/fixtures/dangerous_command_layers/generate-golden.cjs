// Records coc's `shellCommandLayers` (agents/dangerous-command-guard.ts) for
// Rust's `dangerous_command::shell_command_layers`:
//   node generate-golden.cjs <coc>/dist/agents/dangerous-command-guard.js > golden.json
const { shellCommandLayers } = require(process.argv[2]);
const DD = 'dd if=/dev/zero of=/dev/null count=1';
const cases = [
  `/bin/bash -lc "bash -c 'ls'; ${DD}"`,
  `sh -c 'sh -c "sh -c \\"sh -c \\\\\\"sh -c ls\\\\\\"\\""'`,
  `bash -c`, `bash -x ls`, `BASH -c ls`, `/usr/bin/zsh -ec 'a b'`, `fish -c ls`,
  `pwsh -NoProfile -C "a; b" c`, `cmd /K dir`, `cmd /c`, `bash -c "a\\"b" x`, `\\ bash -c ls`,
  `bash  -c\t'x'`, `bash -c $'x'`, `powershell -Command try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}   ls`,
];
console.log(JSON.stringify(cases.map(c => [c, shellCommandLayers(c)])));
