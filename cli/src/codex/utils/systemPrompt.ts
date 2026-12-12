/**
 * Codex-specific system prompt for local mode.
 *
 * This prompt instructs Codex to call the hapi__change_title function
 * to set appropriate chat session titles.
 */

import { trimIdent } from '@/utils/trimIdent';
import { buildSessionCitationSteerInstruction, SESSION_CITATION_DISABLED_STEER } from '@hapi/protocol/sessionCitation';
import { isPeerToolsDisabled } from '@/modules/common/peerTools';
import { buildAgentTitleSteer, isNameOnceAgentTitlePolicy } from '@/modules/common/agentTitlePolicy';
import { withSessionJobInstruction } from '@/modules/common/sessionJobInstruction';
import { withSessionSummaryInstruction } from '@/modules/common/sessionSummaryInstruction';
import { buildTitleInstruction } from '@/modules/common/titleInstruction';

import { isPeerCollaborationEnabled } from '@/modules/common/peerCollaboration';

function buildPeerSteer(env: NodeJS.ProcessEnv = process.env): string {
    return isPeerToolsDisabled(env) ? SESSION_CITATION_DISABLED_STEER : buildSessionCitationSteerInstruction({
        inspectTool: 'functions.hapi__inspect_peer',
        pingTool: 'functions.hapi__ping_peer',
        listPeersTool: 'functions.hapi__list_peers',
        spawnTool: 'functions.hapi__spawn_peer',
        enabled: isPeerCollaborationEnabled(env),
    });
}

const CODEX_TITLE_ALIASES =
    'Prefer calling functions.hapi__change_title. If that exact tool name is unavailable, call an equivalent alias such as hapi__change_title, mcp__hapi__change_title, or hapi_change_title.'

/**
 * Title instruction for Codex to call the hapi MCP tool.
 * Note: Codex exposes MCP tools under the `functions.` namespace,
 * so the tool is called as `functions.hapi__change_title`.
 */
function buildCodexTitleInstruction(env: NodeJS.ProcessEnv = process.env): string {
    return trimIdent(`
        ${isNameOnceAgentTitlePolicy(env)
            ? buildAgentTitleSteer('functions.hapi__change_title', env)
            : buildTitleInstruction('functions.hapi__change_title (or its available alias)')}
        ${isNameOnceAgentTitlePolicy(env) ? CODEX_TITLE_ALIASES : ''}
        ${buildPeerSteer(env)}
    `)
}

export const TITLE_INSTRUCTION = buildCodexTitleInstruction();

/**
 * The system prompt to inject via developer_instructions in local mode.
 * Session-summary contract and agent title policy are resolved at call time.
 */
export function getCodexSystemPrompt(env: NodeJS.ProcessEnv = process.env): string {
    return withSessionSummaryInstruction(withSessionJobInstruction(buildCodexTitleInstruction(env)), env)
}

/** Alias kept for existing call sites / tests that expect a string constant name. */
export const codexSystemPrompt = TITLE_INSTRUCTION
