import { describe, expect, it } from 'vitest';
import { CLAUDE_AGENT_SDK_VERSION } from '../../../src/agents/claude-cli/query';
import { wslCliPackage } from '../../../src/agents/wsl/wsl-agent-cli';

const versionOf = () => '1.2.3';

describe('wslCliPackage', () => {
    it('picks the Linux build at this server\'s version', () => {
        expect(wslCliPackage('claude', { arch: 'x64', musl: false }, versionOf))
            .toEqual({ name: '@anthropic-ai/claude-agent-sdk-linux-x64', version: CLAUDE_AGENT_SDK_VERSION, binary: 'claude' });
        expect(wslCliPackage('codex', { arch: 'arm64', musl: false }, versionOf))
            .toEqual({ name: '@openai/codex', version: '1.2.3-linux-arm64', binary: 'vendor/aarch64-unknown-linux-musl/bin/codex' });
        expect(wslCliPackage('copilot', { arch: 'x64', musl: false }, versionOf))
            .toEqual({ name: '@github/copilot-sdk-linux-x64', version: '1.2.3', binary: 'prebuilds/linux-x64/copilot-runtime' });
    });

    it('picks the musl builds on Alpine', () => {
        expect(wslCliPackage('claude', { arch: 'x64', musl: true }, versionOf).name).toBe('@anthropic-ai/claude-agent-sdk-linux-x64-musl');
        expect(wslCliPackage('copilot', { arch: 'arm64', musl: true }, versionOf))
            .toMatchObject({ name: '@github/copilot-sdk-linuxmusl-arm64', binary: 'prebuilds/linuxmusl-arm64/copilot-runtime' });
    });
});
