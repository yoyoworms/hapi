import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiSessionClient } from '@/api/apiSession';
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { join } from 'node:path';
import { AGY_HAPI_MCP_TOOLS, AGY_SAFE_HAPI_MCP_TOOLS, AGY_SELF_HAPI_MCP_TOOLS, agyHapiMcpToolsFor, getAgySystemPromptAppend } from './systemPrompt';

function makeRealSessionClient(sessionId = 'agy-session-1'): ApiSessionClient {
    return {
        sessionId,
        isPending: () => false,
        materialize: vi.fn(async () => true),
        getMetadata: () => ({}),
        refreshMetadata: vi.fn(async () => true),
        flushMetadata: vi.fn(async () => true),
        updateMetadata: vi.fn(),
        sendAgentMessage: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn() }
    } as unknown as ApiSessionClient;
}

describe('getAgySystemPromptAppend & server-side AGY HAPI MCP bridge boundary', () => {
    const cleanups: Array<() => void> = [];

    beforeEach(() => {
        // The bridge reads the runner's opt-out from process.env.
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '');
        vi.stubEnv('HAPI_ENABLE_PEER_COLLABORATION', '1');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        for (const stop of cleanups.splice(0)) {
            stop();
        }
    });

    it('restricts system prompt instructions to exposed safe tools and preserves /sessions/<id> non-FS guard', () => {
        const prompt = getAgySystemPromptAppend(AGY_SAFE_HAPI_MCP_TOOLS, {});
        expect(prompt).toContain('"change_title"');
        expect(prompt).toContain('skill_lookup');
        expect(prompt).not.toContain('display_media');
        expect(prompt).toContain('Session jobs (`hapi job run`)');
        expect(prompt).toContain('/sessions/<id> is a HAPI hub path');
        expect(prompt).toContain('Peer session MCP tools are not exposed in this Antigravity session');
        expect(prompt).not.toContain('read it with inspect_peer');
        expect(prompt).not.toContain('call "ping_peer"');
        expect(prompt).not.toContain('call "list_peers"');
        expect(prompt).not.toContain('call "spawn_peer"');
        expect(getAgySystemPromptAppend(['change_title'], {})).not.toContain('Session jobs (`hapi job run`)');
    });

    it('includes peer citation tool instructions when peer tools are explicitly enabled', () => {
        const prompt = getAgySystemPromptAppend(
            ['change_title', 'session_job', 'skill_lookup', 'list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer'],
            {}
        );
        expect(prompt).toContain('read it with inspect_peer');
        expect(prompt).toContain('Session jobs (`hapi job run`)');
    });

    it('gates all media before file access on the actual HTTP bridge and advertises them on stdio', async () => {
        const session = makeRealSessionClient();
        const authorizeDisplayMedia = vi.fn(async () => false);
        const bridge = await buildHapiMcpBridge(session, {
            skillLookup: { workingDirectory: process.cwd(), flavor: 'agy' },
            enabledTools: AGY_SELF_HAPI_MCP_TOOLS, authorizeDisplayMedia
        });
        cleanups.push(bridge.server.stop);
        const { args, tools } = bridge.mcpServers.hapi;
        expect(args[args.indexOf('--tools') + 1]).toBe('change_title,display_image,display_video,display_media,session_job,skill_lookup');
        const mcp = new Client({ name: 'agy-test', version: '1' });
        await mcp.connect(new StreamableHTTPClientTransport(new URL(bridge.server.url)));
        try {
            expect((await mcp.listTools()).tools.map(t => t.name).sort()).toEqual([...AGY_SELF_HAPI_MCP_TOOLS].sort());
            for (const name of ['display_image', 'display_video', 'display_media']) {
                expect(tools?.[name]?.approval_mode).toBe('prompt');
                const path = join(process.cwd(), 'does-not-exist');
                const denied = await mcp.callTool({ name, arguments: { path } });
                expect(denied.isError).toBe(true);
                expect(denied.content).toEqual([{ type: 'text', text: expect.stringContaining('not approved') }]);
                expect(authorizeDisplayMedia).toHaveBeenLastCalledWith(name, { path }, expect.anything());
            }
            expect(session.sendAgentMessage).not.toHaveBeenCalled();
            authorizeDisplayMedia.mockResolvedValueOnce(true);
            const sent = await mcp.callTool({ name: 'display_media', arguments: { path: join(process.cwd(), 'package.json') } });
            expect(sent.isError).toBe(false);
            expect(session.sendAgentMessage).toHaveBeenCalledOnce();
        } finally {
            await mcp.close();
        }
    });

    it('adds peer tools only from agy acp 1.5.27, the first runtime verified to ask before MCP calls', () => {
        vi.stubEnv('HAPI_ENABLE_PEER_COLLABORATION', '');
        expect(agyHapiMcpToolsFor('1.6.4')).toEqual(AGY_SELF_HAPI_MCP_TOOLS);
        vi.stubEnv('HAPI_ENABLE_PEER_COLLABORATION', '1');
        expect(agyHapiMcpToolsFor('1.5.27')).toEqual(AGY_HAPI_MCP_TOOLS);
        expect(agyHapiMcpToolsFor('1.5.30+build.1')).toEqual(AGY_HAPI_MCP_TOOLS);
        expect(agyHapiMcpToolsFor('1.6.0')).toEqual(AGY_HAPI_MCP_TOOLS);
        expect(agyHapiMcpToolsFor('2.0.0')).toEqual(AGY_HAPI_MCP_TOOLS);
        for (const version of ['1.5.26', '1.5.27-beta.1', '1.5.2', '1.4.99', '0.9.0', 'dev', '', null, undefined]) {
            expect(agyHapiMcpToolsFor(version)).toEqual(AGY_SELF_HAPI_MCP_TOOLS);
        }
    });

    it('exposes only AGY_HAPI_MCP_TOOLS on the real HTTP/stdio HAPI MCP bridge', async () => {
        const bridge = await buildHapiMcpBridge(makeRealSessionClient(), {
            workingDirectory: process.cwd(),
            skillLookup: { workingDirectory: process.cwd(), flavor: 'agy' },
            enabledTools: AGY_HAPI_MCP_TOOLS
        });
        cleanups.push(bridge.server.stop);

        const toolsArgIdx = bridge.mcpServers.hapi.args.indexOf('--tools');
        expect(toolsArgIdx).toBeGreaterThanOrEqual(0);
        expect(bridge.mcpServers.hapi.args[toolsArgIdx + 1]?.split(',').sort()).toEqual([
            'change_title',
            'display_image',
            'display_media',
            'display_video',
            'inspect_peer',
            'list_peers',
            'ping_peer',
            'session_job',
            'skill_lookup',
            'spawn_peer'
        ]);
    });
});
