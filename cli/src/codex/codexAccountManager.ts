import { randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

import type {
    AddCodexApiEndpointRequest,
    CodexAccountLoginStartResponse,
    CodexAccountLoginStatusResponse,
    CodexAccountSummary,
    CodexAccountsResponse
} from '@hapi/protocol/apiTypes';

import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { CodexAppServerClient } from './codexAppServerClient';
import { resolveCodexHome } from './utils/codexHome';
import type { GetAccountRateLimitsResponse, GetAccountResponse } from './appServerTypes';

export const SYSTEM_CODEX_ACCOUNT_ID = 'system';

type StoredCodexAccount = {
    id: string;
    label: string;
    kind?: 'managed' | 'api';
    planType?: string | null;
    baseUrl?: string;
    model?: string;
    createdAt: number;
};

type CodexAccountRegistry = {
    version: 1;
    defaultAccountId: string;
    accounts: StoredCodexAccount[];
};

type LoginAttempt = {
    id: string;
    accountId: string;
    homeDir: string;
    client: CodexAuthClient;
    upstreamLoginId: string;
    status: 'pending' | 'completed' | 'error';
    account?: CodexAccountSummary;
    error?: string;
    settling: boolean;
    timeout: ReturnType<typeof setTimeout>;
};

export type ResolvedCodexAccount = {
    id: string;
    label: string;
    kind: 'system' | 'managed' | 'api';
    homeDir: string;
    env?: Record<string, string>;
    model?: string;
};

interface CodexAuthClient {
    setNotificationHandler(handler: ((method: string, params: unknown) => void) | null): void;
    initialize(params: {
        clientInfo: { name: string; title: string; version: string };
        capabilities: { experimentalApi: boolean } | null;
    }): Promise<unknown>;
    loginAccount(params: { type: 'chatgptDeviceCode' }): Promise<{
        type: 'chatgptDeviceCode' | 'chatgpt';
        loginId: string;
        verificationUrl?: string;
        userCode?: string;
    }>;
    cancelAccountLogin(loginId: string): Promise<void>;
    readAccount(options?: { refreshToken?: boolean }): Promise<GetAccountResponse>;
    readAccountRateLimits(): Promise<GetAccountRateLimitsResponse>;
    disconnect(): Promise<void>;
}

type CodexAccountManagerOptions = {
    rootDir?: string;
    systemHomeDir?: string;
    clientFactory?: (homeDir: string) => CodexAuthClient;
};

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const FINISHED_ATTEMPT_TTL_MS = 10 * 60 * 1000;
const API_KEY_FILE = 'api-key';
const API_KEY_ENV = 'HAPI_CODEX_API_KEY';
const HAPI_CODEX_SESSION_ENV_KEYS = [
    'HAPI_CODEX_ACCOUNT_ID',
    'HAPI_CODEX_ACCOUNT_LABEL',
    'HAPI_CODEX_ACCOUNT_KIND',
    API_KEY_ENV,
    'HAPI_CODEX_RESUME_PATH'
] as const;
// Managed ChatGPT accounts use the same stable default model as the previous
// HAPI account implementation. Keep this local to the account store so the
// shared runtime does not depend on the removed legacy context policy module.
const HAPI_CODEX_SOL_MODEL_ID = 'gpt-5.6-sol';

function expandHome(path: string): string {
    const expanded = path.replace(/^~(?=$|[\\/])/, homedir());
    return isAbsolute(expanded) ? expanded : resolve(expanded);
}

function getSystemCodexHome(): string {
    // A runner child may inherit CODEX_HOME together with HAPI's per-session
    // account markers. That CODEX_HOME belongs to the child account, not the
    // user's system login; never let it redefine the manager's system home.
    const inheritedSessionIdentity = HAPI_CODEX_SESSION_ENV_KEYS.some(
        (key) => process.env[key] !== undefined
    );
    const configured = inheritedSessionIdentity ? '' : resolveCodexHome(process.env).trim();
    return configured ? expandHome(configured) : join(homedir(), '.codex');
}

function defaultRegistry(): CodexAccountRegistry {
    return {
        version: 1,
        defaultAccountId: SYSTEM_CODEX_ACCOUNT_ID,
        accounts: []
    };
}

function parseRegistry(value: unknown): CodexAccountRegistry {
    if (!value || typeof value !== 'object') return defaultRegistry();
    const record = value as Record<string, unknown>;
    const accounts = Array.isArray(record.accounts)
        ? record.accounts.flatMap((candidate): StoredCodexAccount[] => {
            if (!candidate || typeof candidate !== 'object') return [];
            const account = candidate as Record<string, unknown>;
            if (
                typeof account.id !== 'string'
                || typeof account.label !== 'string'
                || typeof account.createdAt !== 'number'
            ) {
                return [];
            }
            return [{
                id: account.id,
                label: account.label,
                kind: account.kind === 'api' ? 'api' : 'managed',
                planType: typeof account.planType === 'string' ? account.planType : null,
                baseUrl: typeof account.baseUrl === 'string' ? account.baseUrl : undefined,
                model: typeof account.model === 'string' ? account.model : undefined,
                createdAt: account.createdAt
            }];
        })
        : [];
    const requestedDefault = typeof record.defaultAccountId === 'string'
        ? record.defaultAccountId
        : SYSTEM_CODEX_ACCOUNT_ID;
    return {
        version: 1,
        defaultAccountId: requestedDefault === SYSTEM_CODEX_ACCOUNT_ID
            || accounts.some((account) => account.id === requestedDefault)
            ? requestedDefault
            : SYSTEM_CODEX_ACCOUNT_ID,
        accounts
    };
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function parseLoginCompleted(params: unknown): { loginId: string | null; success: boolean; error?: string } | null {
    const record = asRecord(params);
    if (!record || typeof record.success !== 'boolean') return null;
    return {
        loginId: typeof record.loginId === 'string' ? record.loginId : null,
        success: record.success,
        error: typeof record.error === 'string' ? record.error : undefined
    };
}

function parseAccountIdentity(response: GetAccountResponse): {
    authenticated: boolean;
    label?: string;
    planType?: string | null;
} {
    const account = response.account;
    if (!account || account.type !== 'chatgpt') {
        return { authenticated: false };
    }
    return {
        authenticated: true,
        label: typeof account.email === 'string' && account.email.trim()
            ? account.email.trim()
            : undefined,
        planType: typeof account.planType === 'string' ? account.planType : null
    };
}

function parseLimit(value: unknown): { usedPercent?: number | null; resetsAt?: number | null } | null {
    const record = asRecord(value);
    if (!record) return null;
    return {
        usedPercent: typeof record.usedPercent === 'number' ? record.usedPercent : null,
        resetsAt: typeof record.resetsAt === 'number' ? record.resetsAt : null
    };
}

function escapeTomlString(value: string): string {
    return JSON.stringify(value);
}

const LEGACY_HAPI_CONTEXT_KEYS = new Set([
    'model_context_window',
    'model_auto_compact_token_limit',
    'model_auto_compact_token_limit_scope'
]);

/**
 * HAPI used to persist a fixed context catalog in the Codex home.  Keep this
 * migration deliberately narrow: remove only the catalog filenames that HAPI
 * itself generated, and leave a user's arbitrary `model_catalog_json` alone.
 */
const LEGACY_HAPI_CATALOG_BASENAMES = new Set([
    'code-cli-350k.json',
    'code-cli-372k.json'
]);

const LEGACY_HAPI_SYSTEM_CONTEXT_PROFILES = [
    {
        model_context_window: '350000',
        model_auto_compact_token_limit: '320000'
    },
    {
        model_context_window: '372000',
        model_auto_compact_token_limit: '330000'
    }
] as const;

function stripTomlComment(value: string): string {
    let quoted = false;
    for (let index = 0; index < value.length; index += 1) {
        const character = value[index];
        if (character === '"') {
            quoted = !quoted;
        } else if (character === '#' && !quoted) {
            return value.slice(0, index);
        }
    }
    return value;
}

function normalizeTomlValue(value: string): string {
    return stripTomlComment(value).trim().replaceAll('_', '');
}

function parseTomlString(value: string): string | null {
    const trimmed = stripTomlComment(value).trim();
    if (!trimmed.startsWith('"')) return null;
    try {
        const parsed = JSON.parse(trimmed);
        return typeof parsed === 'string' ? parsed : null;
    } catch {
        return null;
    }
}

async function readCodexModelProvider(homeDir: string): Promise<string> {
    const contents = await readFile(join(homeDir, 'config.toml'), 'utf8').catch(() => '');
    for (const line of contents.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('[')) break;
        const equalsIndex = line.indexOf('=');
        if (equalsIndex < 0 || line.slice(0, equalsIndex).trim() !== 'model_provider') continue;
        return parseTomlString(line.slice(equalsIndex + 1)) ?? 'openai';
    }
    return 'openai';
}

async function readJsonlHeader(path: string): Promise<{
    line: Buffer;
    remainderOffset: number;
    hasNewline: boolean;
}> {
    const file = await open(path, 'r');
    const chunks: Buffer[] = [];
    let position = 0;
    try {
        while (true) {
            const buffer = Buffer.allocUnsafe(64 * 1024);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
            if (bytesRead === 0) {
                return { line: Buffer.concat(chunks), remainderOffset: position, hasNewline: false };
            }
            const chunk = buffer.subarray(0, bytesRead);
            const newlineIndex = chunk.indexOf(0x0a);
            if (newlineIndex >= 0) {
                chunks.push(Buffer.from(chunk.subarray(0, newlineIndex)));
                return {
                    line: Buffer.concat(chunks),
                    remainderOffset: position + newlineIndex + 1,
                    hasNewline: true
                };
            }
            chunks.push(Buffer.from(chunk));
            position += bytesRead;
        }
    } finally {
        await file.close();
    }
}

async function copyTranscriptForProvider(
    sourcePath: string,
    temporaryPath: string,
    modelProvider: string
): Promise<void> {
    try {
        const header = await readJsonlHeader(sourcePath);
        const metadata = asRecord(JSON.parse(header.line.toString('utf8')));
        const payload = asRecord(metadata?.payload);
        if (metadata?.type !== 'session_meta' || !payload) {
            throw new Error('Codex rollout is missing session metadata');
        }
        if (payload.model_provider === modelProvider) {
            await pipeline(
                createReadStream(sourcePath),
                createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 })
            );
            return;
        }

        payload.model_provider = modelProvider;
        async function* contents() {
            yield Buffer.from(`${JSON.stringify(metadata)}${header.hasNewline ? '\n' : ''}`);
            yield* createReadStream(sourcePath, { start: header.remainderOffset });
        }
        await pipeline(
            Readable.from(contents()),
            createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 })
        );
    } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => {});
        throw error;
    }
}

function isLegacyHapiCatalogPath(homeDir: string, value: string): boolean {
    const parsed = parseTomlString(value);
    if (!parsed) return false;

    const catalogPath = resolve(homeDir, parsed);
    const relativePath = relative(homeDir, catalogPath);
    if (
        relativePath.startsWith('..')
        || isAbsolute(relativePath)
        || !relativePath.split(/[\\/]/u).includes('model-catalogs')
    ) {
        return false;
    }
    return LEGACY_HAPI_CATALOG_BASENAMES.has(basename(catalogPath));
}

async function normalizeCodexAccountConfig(
    homeDir: string,
    kind: 'system' | 'managed' | 'api'
): Promise<void> {
    const path = join(homeDir, 'config.toml');
    let contents: string;
    try {
        contents = await readFile(path, 'utf8');
    } catch {
        return;
    }

    const hadTrailingNewline = contents.endsWith('\n');
    const rootValues = new Map<string, string>();
    let inTable = false;
    for (const line of contents.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('[')) {
            inTable = true;
            continue;
        }
        if (inTable) continue;
        const equalsIndex = line.indexOf('=');
        if (equalsIndex < 0) continue;
        const key = line.slice(0, equalsIndex).trim();
        if (key) rootValues.set(key, normalizeTomlValue(line.slice(equalsIndex + 1)));
    }
    const hasLegacySystemContextProfile = kind === 'system'
        && LEGACY_HAPI_SYSTEM_CONTEXT_PROFILES.some((profile) => (
            rootValues.get('model_context_window') === profile.model_context_window
            && rootValues.get('model_auto_compact_token_limit')
                === profile.model_auto_compact_token_limit
        ));

    inTable = false;
    const lines = contents.split(/\r?\n/).filter((line) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('[')) {
            inTable = true;
            return true;
        }
        const key = line.split('=', 1)[0]?.trim();
        if (
            key
            && LEGACY_HAPI_CONTEXT_KEYS.has(key)
            && kind !== 'system'
        ) {
            return false;
        }
        // These are root-level settings from the old HAPI context policy. Do
        // not touch similarly named keys inside a user-defined TOML table.
        if (!inTable) {
            if (
                key
                && LEGACY_HAPI_CONTEXT_KEYS.has(key)
                && hasLegacySystemContextProfile
            ) {
                return false;
            }
            if (
                key === 'model_catalog_json'
                && isLegacyHapiCatalogPath(homeDir, line.slice(line.indexOf('=') + 1))
            ) {
                return false;
            }
        }
        return true;
    });
    if (hadTrailingNewline && lines.at(-1) === '') lines.pop();
    if (kind === 'managed' && !lines.some((line) => /^\s*model\s*=/.test(line))) {
        const insertAt = lines[0]?.trimStart().startsWith('#') ? 1 : 0;
        lines.splice(insertAt, 0, `model = ${escapeTomlString(HAPI_CODEX_SOL_MODEL_ID)}`);
    }
    const normalized = `${lines.join('\n')}${hadTrailingNewline ? '\n' : ''}`;
    if (normalized === contents) return;
    await writeFile(path, normalized, { encoding: 'utf8', mode: 0o600 });
    await chmod(path, 0o600).catch(() => {});
}

async function normalizeManagedAccountConfig(
    homeDir: string,
    kind: 'managed' | 'api'
): Promise<void> {
    await normalizeCodexAccountConfig(homeDir, kind);
}

export async function findTranscriptPath(root: string, sessionId: string): Promise<string | null> {
    const candidates: Array<{ path: string; mtimeMs: number }> = [];
    const visit = async (directory: string): Promise<void> => {
        let entries: import('node:fs').Dirent[];
        try {
            entries = await readdir(directory, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const fullPath = join(directory, entry.name);
            if (entry.isDirectory()) {
                await visit(fullPath);
                continue;
            }
            if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !entry.name.includes(sessionId)) {
                continue;
            }
            const fileStat = await stat(fullPath).catch(() => null);
            if (fileStat) candidates.push({ path: fullPath, mtimeMs: fileStat.mtimeMs });
        }
    };
    await visit(root);
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0]?.path ?? null;
}

async function findAccountTranscriptPath(homeDir: string, sessionId: string): Promise<string | null> {
    const candidates = await Promise.all(
        ['sessions', 'archived_sessions'].map(async (directory) => {
            const path = await findTranscriptPath(join(homeDir, directory), sessionId);
            if (!path) return null;
            const fileStat = await stat(path).catch(() => null);
            return fileStat ? { path, mtimeMs: fileStat.mtimeMs } : null;
        })
    );
    return candidates
        .filter((candidate): candidate is { path: string; mtimeMs: number } => candidate !== null)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]?.path ?? null;
}

export class CodexAccountManager {
    private readonly rootDir: string;
    private readonly accountsDir: string;
    private readonly registryFile: string;
    private readonly systemHomeDir: string;
    private readonly clientFactory: (homeDir: string) => CodexAuthClient;
    private readonly attempts = new Map<string, LoginAttempt>();
    private writeQueue: Promise<void> = Promise.resolve();

    constructor(options: CodexAccountManagerOptions = {}) {
        this.rootDir = options.rootDir ?? configuration.happyHomeDir;
        this.accountsDir = join(this.rootDir, 'codex-accounts');
        this.registryFile = join(this.rootDir, 'codex-accounts.json');
        this.systemHomeDir = options.systemHomeDir ?? getSystemCodexHome();
        this.clientFactory = options.clientFactory
            ?? ((homeDir) => new CodexAppServerClient({
                env: {
                    CODEX_HOME: homeDir,
                    HAPI_CODEX_ACCOUNT_ID: undefined,
                    HAPI_CODEX_ACCOUNT_LABEL: undefined,
                    HAPI_CODEX_ACCOUNT_KIND: undefined,
                    HAPI_CODEX_SOURCE_ACCOUNT_ID: undefined,
                    HAPI_CODEX_API_KEY: undefined,
                    HAPI_CODEX_RESUME_PATH: undefined
                }
            }));
    }

    async listAccounts(): Promise<CodexAccountsResponse> {
        const registry = await this.readRegistry();
        const systemStored: StoredCodexAccount = {
            id: SYSTEM_CODEX_ACCOUNT_ID,
            label: 'System default',
            createdAt: 0
        };
        const summaries = await Promise.all([
            this.probeAccount(systemStored, 'system', this.systemHomeDir, registry.defaultAccountId),
            ...registry.accounts.map((account) => this.probeAccount(
                account,
                account.kind === 'api' ? 'api' : 'managed',
                this.getManagedHome(account.id),
                registry.defaultAccountId
            ))
        ]);
        return {
            success: true,
            accounts: summaries,
            defaultAccountId: registry.defaultAccountId
        };
    }

    async startLogin(): Promise<CodexAccountLoginStartResponse> {
        const accountId = randomUUID();
        const attemptId = randomUUID();
        const homeDir = this.getManagedHome(accountId);
        await mkdir(homeDir, { recursive: true, mode: 0o700 });
        await chmod(homeDir, 0o700).catch(() => {});
        await writeFile(
            join(homeDir, 'config.toml'),
            [
                '# Managed by HAPI. This account is isolated from the system Codex login.',
                `model = ${escapeTomlString(HAPI_CODEX_SOL_MODEL_ID)}`,
                'cli_auth_credentials_store = "file"',
                ''
            ].join('\n'),
            { encoding: 'utf8', mode: 0o600 }
        );

        const client = this.clientFactory(homeDir);
        try {
            await client.initialize({
                clientInfo: {
                    name: 'hapi',
                    title: 'HAPI',
                    version: configuration.currentCliVersion
                },
                capabilities: { experimentalApi: true }
            });

            const response = await client.loginAccount({ type: 'chatgptDeviceCode' });
            if (
                response.type !== 'chatgptDeviceCode'
                || !response.verificationUrl
                || !response.userCode
            ) {
                throw new Error('Codex did not return a device-code login');
            }

            const timeout = setTimeout(() => {
                void this.failAttempt(attemptId, 'Codex account login timed out');
            }, LOGIN_TIMEOUT_MS);
            timeout.unref();

            const attempt: LoginAttempt = {
                id: attemptId,
                accountId,
                homeDir,
                client,
                upstreamLoginId: response.loginId,
                status: 'pending',
                settling: false,
                timeout
            };
            this.attempts.set(attemptId, attempt);
            client.setNotificationHandler((method, params) => {
                if (method !== 'account/login/completed') return;
                const completed = parseLoginCompleted(params);
                if (!completed || completed.loginId !== response.loginId) return;
                if (completed.success) {
                    void this.completeAttempt(attemptId);
                } else {
                    void this.failAttempt(attemptId, completed.error ?? 'Codex account login failed');
                }
            });

            return {
                success: true,
                attemptId,
                accountId,
                verificationUrl: response.verificationUrl,
                userCode: response.userCode
            };
        } catch (error) {
            await client.disconnect().catch(() => {});
            await rm(homeDir, { recursive: true, force: true }).catch(() => {});
            return {
                success: false,
                error: error instanceof Error ? error.message : String(error)
            };
        }
    }

    getLoginStatus(attemptId: string): CodexAccountLoginStatusResponse {
        const attempt = this.attempts.get(attemptId);
        if (!attempt) {
            return {
                success: false,
                status: 'not_found',
                error: 'Codex account login attempt not found'
            };
        }
        if (attempt.status === 'completed' && attempt.account) {
            return { success: true, status: 'completed', account: attempt.account };
        }
        if (attempt.status === 'error') {
            return {
                success: false,
                status: 'error',
                error: attempt.error ?? 'Codex account login failed'
            };
        }
        return { success: true, status: 'pending' };
    }

    async addApiEndpoint(input: AddCodexApiEndpointRequest): Promise<CodexAccountsResponse> {
        const baseUrl = new URL(input.baseUrl);
        if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
            throw new Error('Codex API base URL must use http or https');
        }

        const accountId = randomUUID();
        const homeDir = this.getManagedHome(accountId);
        const normalizedBaseUrl = baseUrl.toString().replace(/\/$/, '');
        await mkdir(homeDir, { recursive: true, mode: 0o700 });
        await chmod(homeDir, 0o700).catch(() => {});
        try {
            await writeFile(join(homeDir, API_KEY_FILE), input.apiKey.trim(), {
                encoding: 'utf8',
                mode: 0o600
            });
            await writeFile(
                join(homeDir, 'config.toml'),
                [
                    '# Managed by HAPI. The API key is stored only on this runner.',
                    `model = ${escapeTomlString(input.model.trim())}`,
                    'model_provider = "hapi_endpoint"',
                    '',
                    '[model_providers.hapi_endpoint]',
                    `name = ${escapeTomlString(input.label.trim())}`,
                    `base_url = ${escapeTomlString(normalizedBaseUrl)}`,
                    `env_key = ${escapeTomlString(API_KEY_ENV)}`,
                    'wire_api = "responses"',
                    'requires_openai_auth = true',
                    ''
                ].join('\n'),
                { encoding: 'utf8', mode: 0o600 }
            );
            await this.mutateRegistry((registry) => {
                registry.accounts.push({
                    id: accountId,
                    label: input.label.trim(),
                    kind: 'api',
                    baseUrl: normalizedBaseUrl,
                    model: input.model.trim(),
                    createdAt: Date.now()
                });
            });
        } catch (error) {
            await rm(homeDir, { recursive: true, force: true }).catch(() => {});
            throw error;
        }
        return await this.listAccounts();
    }

    async setDefaultAccount(accountId: string): Promise<CodexAccountsResponse> {
        if (accountId !== SYSTEM_CODEX_ACCOUNT_ID) {
            const registry = await this.readRegistry();
            const account = registry.accounts.find((candidate) => candidate.id === accountId);
            if (!account) {
                throw new Error('Codex account not found');
            }
            const credentialFile = account.kind === 'api' ? API_KEY_FILE : 'auth.json';
            if (!existsSync(join(this.getManagedHome(accountId), credentialFile))) {
                throw new Error('Selected Codex account is not authenticated');
            }
        }
        await this.mutateRegistry((registry) => {
            if (
                accountId !== SYSTEM_CODEX_ACCOUNT_ID
                && !registry.accounts.some((account) => account.id === accountId)
            ) {
                throw new Error('Codex account not found');
            }
            registry.defaultAccountId = accountId;
        });
        return await this.listAccounts();
    }

    async removeAccount(accountId: string): Promise<CodexAccountsResponse> {
        if (accountId === SYSTEM_CODEX_ACCOUNT_ID) {
            throw new Error('The system Codex account cannot be removed from HAPI');
        }
        let removed = false;
        await this.mutateRegistry((registry) => {
            const next = registry.accounts.filter((account) => account.id !== accountId);
            removed = next.length !== registry.accounts.length;
            registry.accounts = next;
            if (registry.defaultAccountId === accountId) {
                registry.defaultAccountId = SYSTEM_CODEX_ACCOUNT_ID;
            }
        });
        if (!removed) throw new Error('Codex account not found');
        await rm(this.getManagedHome(accountId), { recursive: true, force: true });
        return await this.listAccounts();
    }

    async resolveAccount(accountId?: string): Promise<ResolvedCodexAccount> {
        const registry = await this.readRegistry();
        const selectedId = accountId?.trim() || registry.defaultAccountId;
        if (selectedId === SYSTEM_CODEX_ACCOUNT_ID) {
            // Migrate old HAPI context overrides out of the user's system
            // Codex config. Ordinary models must inherit Codex defaults; the
            // current 1M picker variants apply their overrides per thread.
            await normalizeCodexAccountConfig(this.systemHomeDir, 'system');
            return {
                id: SYSTEM_CODEX_ACCOUNT_ID,
                label: 'System default',
                kind: 'system',
                homeDir: this.systemHomeDir
            };
        }
        const account = registry.accounts.find((candidate) => candidate.id === selectedId);
        if (!account) throw new Error('Selected Codex account is not available on this runner');
        const homeDir = this.getManagedHome(account.id);
        const kind = account.kind === 'api' ? 'api' : 'managed';
        await normalizeManagedAccountConfig(homeDir, kind);
        const credentialFile = kind === 'api' ? API_KEY_FILE : 'auth.json';
        if (!existsSync(join(homeDir, credentialFile))) {
            throw new Error('Selected Codex account is not authenticated');
        }
        if (kind === 'api') {
            const apiKey = (await readFile(join(homeDir, API_KEY_FILE), 'utf8')).trim();
            if (!apiKey) throw new Error('Selected Codex API endpoint has no API key');
            return {
                id: account.id,
                label: account.label,
                kind,
                homeDir,
                env: { [API_KEY_ENV]: apiKey },
                model: account.model
            };
        }
        return {
            id: account.id,
            label: account.label,
            kind,
            homeDir
        };
    }

    /**
     * Resolve the account that actually owns an existing Codex rollout.
     *
     * Older runners could inherit a managed CODEX_HOME while recording the
     * session as "system". Prefer the recorded account when it contains the
     * rollout; otherwise recover only when exactly one other local account
     * contains the requested thread.
     */
    async resolveAccountForResume(
        accountId: string | undefined,
        sessionId: string
    ): Promise<ResolvedCodexAccount> {
        let requested: ResolvedCodexAccount;
        try {
            requested = await this.resolveAccount(accountId);
        } catch (error) {
            // A session can outlive the managed account that originally
            // launched it.  Account removal must not make the historical
            // session permanently unreopenable; fall back to the system
            // Codex home so the normal resume path can still inspect it.
            if (
                accountId
                && accountId.trim() !== SYSTEM_CODEX_ACCOUNT_ID
                && error instanceof Error
                && /not available|not authenticated|not found/i.test(error.message)
            ) {
                logger.debug('[CodexAccountManager] Falling back to system account for removed resume account', {
                    sessionId,
                    removedAccountId: accountId
                });
                requested = await this.resolveAccount(SYSTEM_CODEX_ACCOUNT_ID);
            } else {
                throw error;
            }
        }
        const requestedPath = await findAccountTranscriptPath(requested.homeDir, sessionId);
        if (requestedPath) return requested;

        const registry = await this.readRegistry();
        const candidateIds = [
            SYSTEM_CODEX_ACCOUNT_ID,
            ...registry.accounts.map((account) => account.id)
        ].filter((candidateId) => candidateId !== requested.id);
        const matches: Array<{ account: ResolvedCodexAccount; transcriptPath: string; mtimeMs: number }> = [];

        for (const candidateId of candidateIds) {
            let candidate: ResolvedCodexAccount;
            try {
                candidate = await this.resolveAccount(candidateId);
            } catch {
                continue;
            }
            const transcriptPath = await findAccountTranscriptPath(candidate.homeDir, sessionId);
            if (transcriptPath) {
                const transcriptStat = await stat(transcriptPath).catch(() => null);
                matches.push({ account: candidate, transcriptPath, mtimeMs: transcriptStat?.mtimeMs ?? 0 });
            }
        }

        if (matches.length === 1) {
            const recovered = matches[0]!.account;
            logger.debug('[CodexAccountManager] Recovered mismatched resume account metadata', {
                sessionId,
                recordedAccountId: requested.id,
                actualAccountId: recovered.id
            });
            return recovered;
        }
        if (matches.length > 1) {
            // Older HAPI versions copied a rollout while migrating accounts,
            // leaving the same thread in more than one local CODEX_HOME. A
            // cold resume must remain usable: prefer the newest complete
            // rollout (the one most recently written by the runner), rather
            // than making the user choose an account that is no longer shown
            // in the session metadata.
            matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
            const recovered = matches[0]!.account;
            logger.warn('[CodexAccountManager] Multiple local rollouts found; selected newest transcript', {
                sessionId,
                recordedAccountId: requested.id,
                selectedAccountId: recovered.id,
                candidateAccountIds: matches.map(match => match.account.id)
            });
            return recovered;
        }
        return requested;
    }

    async prepareSessionSwitch(
        sourceAccountId: string,
        targetAccountId: string,
        sessionId: string
    ): Promise<{ resumePath: string | null; sourceAccount: ResolvedCodexAccount }> {
        const source = await this.resolveAccountForResume(sourceAccountId, sessionId);
        const target = await this.resolveAccount(targetAccountId);
        if (source.id === target.id) {
            return { resumePath: null, sourceAccount: source };
        }

        const sourcePath = await findAccountTranscriptPath(source.homeDir, sessionId);
        if (!sourcePath) {
            // Legacy metadata may name the wrong source even though the exact
            // conversation already belongs to the explicitly selected target.
            const existingTargetPath = await findAccountTranscriptPath(target.homeDir, sessionId);
            if (existingTargetPath) {
                return { resumePath: existingTargetPath, sourceAccount: target };
            }
            throw new Error(`Codex conversation ${sessionId} was not found in account ${source.label}`);
        }

        const destinationDirectory = join(target.homeDir, 'sessions', 'hapi-migrated', sessionId);
        await mkdir(destinationDirectory, { recursive: true, mode: 0o700 });
        const destinationPath = join(destinationDirectory, basename(sourcePath));
        const temporaryPath = `${destinationPath}.${process.pid}.${randomUUID()}.tmp`;
        const targetModelProvider = await readCodexModelProvider(target.homeDir);
        await copyTranscriptForProvider(sourcePath, temporaryPath, targetModelProvider);
        await chmod(temporaryPath, 0o600).catch(() => {});
        await rename(temporaryPath, destinationPath);
        return { resumePath: destinationPath, sourceAccount: source };
    }

    private async completeAttempt(attemptId: string): Promise<void> {
        const attempt = this.attempts.get(attemptId);
        if (!attempt || attempt.settling || attempt.status !== 'pending') return;
        attempt.settling = true;
        try {
            const accountResponse = await attempt.client.readAccount({ refreshToken: false });
            const identity = parseAccountIdentity(accountResponse);
            if (!identity.authenticated) {
                throw new Error('Codex login completed without an authenticated ChatGPT account');
            }
            const stored: StoredCodexAccount = {
                id: attempt.accountId,
                label: identity.label ?? `Codex account ${attempt.accountId.slice(0, 8)}`,
                kind: 'managed',
                planType: identity.planType,
                createdAt: Date.now()
            };
            await this.mutateRegistry((registry) => {
                registry.accounts = [
                    ...registry.accounts.filter((account) => account.id !== stored.id),
                    stored
                ];
            });
            const registry = await this.readRegistry();
            const limits = await attempt.client.readAccountRateLimits().catch(() => null);
            attempt.account = {
                id: stored.id,
                label: stored.label,
                kind: 'managed',
                isDefault: stored.id === registry.defaultAccountId,
                authenticated: true,
                planType: stored.planType ?? null,
                primaryLimit: parseLimit(limits?.rateLimits?.primary),
                secondaryLimit: parseLimit(limits?.rateLimits?.secondary)
            };
            attempt.status = 'completed';
            attempt.error = undefined;
            this.scheduleAttemptCleanup(attempt);
        } catch (error) {
            attempt.status = 'error';
            attempt.error = error instanceof Error ? error.message : String(error);
            await rm(attempt.homeDir, { recursive: true, force: true }).catch(() => {});
            this.scheduleAttemptCleanup(attempt);
        } finally {
            attempt.settling = false;
            clearTimeout(attempt.timeout);
            await attempt.client.disconnect().catch(() => {});
        }
    }

    private async failAttempt(attemptId: string, message: string): Promise<void> {
        const attempt = this.attempts.get(attemptId);
        if (!attempt || attempt.status !== 'pending' || attempt.settling) return;
        attempt.settling = true;
        try {
            attempt.status = 'error';
            attempt.error = message;
            clearTimeout(attempt.timeout);
            await attempt.client.cancelAccountLogin(attempt.upstreamLoginId).catch(() => {});
            await attempt.client.disconnect().catch(() => {});
            await rm(attempt.homeDir, { recursive: true, force: true }).catch(() => {});
            this.scheduleAttemptCleanup(attempt);
        } finally {
            attempt.settling = false;
        }
    }

    private scheduleAttemptCleanup(attempt: LoginAttempt): void {
        const cleanup = setTimeout(() => {
            this.attempts.delete(attempt.id);
        }, FINISHED_ATTEMPT_TTL_MS);
        cleanup.unref();
    }

    private async probeAccount(
        account: StoredCodexAccount,
        kind: 'system' | 'managed' | 'api',
        homeDir: string,
        defaultAccountId: string
    ): Promise<CodexAccountSummary> {
        if (kind !== 'system') {
            await normalizeManagedAccountConfig(homeDir, kind);
        }
        if (kind === 'api') {
            return {
                id: account.id,
                label: account.label,
                kind,
                isDefault: account.id === defaultAccountId,
                authenticated: existsSync(join(homeDir, API_KEY_FILE)),
                baseUrl: account.baseUrl,
                model: account.model
            };
        }
        const client = this.clientFactory(homeDir);
        try {
            await client.initialize({
                clientInfo: {
                    name: 'hapi',
                    title: 'HAPI',
                    version: configuration.currentCliVersion
                },
                capabilities: { experimentalApi: true }
            });
            const identity = parseAccountIdentity(await client.readAccount({ refreshToken: false }));
            let limits: GetAccountRateLimitsResponse | null = null;
            if (identity.authenticated) {
                limits = await client.readAccountRateLimits().catch(() => null);
            }
            return {
                id: account.id,
                label: identity.label ?? account.label,
                kind,
                isDefault: account.id === defaultAccountId,
                authenticated: identity.authenticated,
                planType: identity.planType ?? account.planType ?? null,
                primaryLimit: parseLimit(limits?.rateLimits?.primary),
                secondaryLimit: parseLimit(limits?.rateLimits?.secondary)
            };
        } catch (error) {
            logger.debug('[CodexAccountManager] Failed to inspect account', {
                accountId: account.id,
                error: error instanceof Error ? error.message : String(error)
            });
            return {
                id: account.id,
                label: account.label,
                kind,
                isDefault: account.id === defaultAccountId,
                authenticated: false,
                planType: account.planType ?? null,
                error: error instanceof Error ? error.message : String(error)
            };
        } finally {
            await client.disconnect().catch(() => {});
        }
    }

    private getManagedHome(accountId: string): string {
        if (!/^[0-9a-f-]{36}$/i.test(accountId)) {
            throw new Error('Invalid Codex account id');
        }
        return join(this.accountsDir, accountId);
    }

    private async readRegistry(): Promise<CodexAccountRegistry> {
        try {
            const content = await readFile(this.registryFile, 'utf8');
            return parseRegistry(JSON.parse(content) as unknown);
        } catch (error) {
            const code = asRecord(error)?.code;
            if (code === 'ENOENT') return defaultRegistry();
            logger.debug('[CodexAccountManager] Failed to read registry', error);
            throw new Error('Failed to read the local Codex account registry', { cause: error });
        }
    }

    private async mutateRegistry(mutator: (registry: CodexAccountRegistry) => void): Promise<void> {
        const operation = this.writeQueue.then(async () => {
            const registry = await this.readRegistry();
            mutator(registry);
            await mkdir(this.rootDir, { recursive: true, mode: 0o700 });
            await mkdir(this.accountsDir, { recursive: true, mode: 0o700 });
            const tempFile = `${this.registryFile}.${process.pid}.${randomUUID()}.tmp`;
            await writeFile(tempFile, JSON.stringify(registry, null, 2), {
                encoding: 'utf8',
                mode: 0o600
            });
            await rename(tempFile, this.registryFile);
            await chmod(this.registryFile, 0o600).catch(() => {});
        });
        this.writeQueue = operation.catch(() => {});
        await operation;
    }
}

export const codexAccountManager = new CodexAccountManager();
