import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, chmod, rm, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { configuration } from '@/configuration';
import { bootstrapSession, bootstrapExistingSession, isPreSharedCodexRow } from '@/agent/sessionFactory';
import { notifyRunnerSessionStarted } from '@/runner/controlClient';
import { runGit } from '@/utils/git';
import { getProcessStartMarker, killProcessByChildProcess } from '@/utils/process';
import { logger } from '@/ui/logger';
import { CodexAppServerClient, isIndeterminateError } from '../codexAppServerClient';
import { saveRuntime, runtimeDirectory, runtimeAuthHash, findColdBinding, withThreadOwnership, type CodexRuntimeRecord } from './registry';
import { startCodexGateway, record, string, type Envelope } from './gateway';
import { resolveSharedCodex, resumeSharedThread, sharedLaunchConfig, initializeSharedClient, checkSharedCapabilities, takeReservedSessionId, type SharedLaunchOptions } from './launch';
import { SharedCodexRoot } from './root';
import { codexAccountManager, findTranscriptPath } from '../codexAccountManager';
import type { ResponseItem } from '../appServerTypes';
import { installLegacyRollout, isPaginatedRollout, prepareLegacyRollout } from './legacyRollout';
import { buildForkSessionSummary } from '@hapi/protocol';

export type RuntimeReady = { sessionId: string; runtime: CodexRuntimeRecord };
type Reservation = { root: SharedCodexRoot; resumeId?: string };

// Third-party Responses gateways commonly reject or stall on very large
// historical rollouts. Replaying hundreds of MB is not a useful recovery
// operation; HAPI already retains the transcript independently.
const MAX_NATIVE_RESUME_ROLLOUT_BYTES = 250 * 1024 * 1024;

/**
 * Third-party OpenAI-compatible providers often validate reasoning item IDs
 * more strictly than the native Codex provider.  A rollout created by another
 * provider can therefore fail cold-resume with e.g. "reasoning IDs must begin
 * with 'rs'".  Re-label only the incompatible reasoning IDs; the textual
 * history and all other item IDs remain intact.
 */
function isInvalidReasoningIdError(error: unknown): boolean {
    return error instanceof Error && /reasoning IDs must begin with ['"]rs['"]/iu.test(error.message);
}

function isResumeTimeoutError(error: unknown): boolean {
    return error instanceof Error && /thread\/resume.*timed out|timed out.*thread\/resume|no rollout found for thread/i.test(error.message);
}

function normalizedResumeHistory(raw: unknown): ResponseItem[] {
    const thread = record(record(raw).thread);
    const turns = Array.isArray(thread.turns) ? thread.turns : [];
    const items: ResponseItem[] = [];
    for (const turn of turns) {
        const turnRecord = record(turn);
        if (!Array.isArray(turnRecord.items)) continue;
        for (const item of turnRecord.items) {
            const responseItem = record(item);
            if (responseItem.type === 'reasoning') {
                const id = string(responseItem.id);
                if (id && !id.startsWith('rs')) {
                    items.push({ ...responseItem, id: `rs${randomUUID().replaceAll('-', '')}` });
                    continue;
                }
            }
            items.push(responseItem);
        }
    }
    return items;
}

function gitInfo(cwd: string): { sha: string | null; branch: string | null; originUrl: string | null } {
    const git = (...args: string[]) => runGit(args, cwd, 3_000);
    let originUrl = git('remote', 'get-url', 'origin');
    if (originUrl && /^https?:/.test(originUrl)) {
        try { const url = new URL(originUrl); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; originUrl = url.toString(); }
        catch { originUrl = null; }
    }
    return { sha: git('rev-parse', 'HEAD'), branch: git('symbolic-ref', '--short', 'HEAD'), originUrl };
}
async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No private port');
    await new Promise<void>(resolve => server.close(() => resolve())); return address.port;
}

/** One ordinary CLI execution owns one private engine, with concurrent frontends. */
export async function runSharedRuntime(options: SharedLaunchOptions, onReady?: (ready: RuntimeReady) => void, abortSignal?: AbortSignal): Promise<void> {
    abortSignal?.throwIfAborted();
    const command = resolveSharedCodex();
    const switchingCodexAccount = Boolean(
        options.codexSourceAccountId
        && options.codexAccountId
        && options.codexSourceAccountId !== options.codexAccountId
    );
    let sourceAccountKind: 'system' | 'managed' | 'api' | undefined;
    let migratedResumePath: string | null = null;
    if (switchingCodexAccount) {
        if (!options.resumeSessionId) {
            throw new Error('Codex account switching requires an existing Codex session');
        }
        const preparedSwitch = await codexAccountManager.prepareSessionSwitch(
            options.codexSourceAccountId!,
            options.codexAccountId!,
            options.resumeSessionId
        );
        sourceAccountKind = preparedSwitch.sourceAccount.kind;
        migratedResumePath = preparedSwitch.resumePath;
    }
    const account = options.resumeSessionId && !switchingCodexAccount
        ? await codexAccountManager.resolveAccountForResume(options.codexAccountId, options.resumeSessionId)
        : await codexAccountManager.resolveAccount(options.codexAccountId);
    const requestedModel = options.model?.trim();
    if (switchingCodexAccount && sourceAccountKind === 'api' && account.kind !== 'api') {
        // A custom endpoint's model id is not meaningful after switching
        // into a ChatGPT-managed identity; let that account's config win.
        options.model = undefined;
    } else if (account.model && (!requestedModel || requestedModel === 'auto' || switchingCodexAccount)) {
        options.model = account.model;
    }
    const launch = sharedLaunchConfig(options, options.workingDirectory ?? process.cwd());
    const id = randomUUID();
    await mkdir(account.homeDir, { recursive: true, mode: 0o700 });
    const home = await realpath(account.homeDir);
    await mkdir(runtimeDirectory(), { recursive: true, mode: 0o700 });
    // Unix sockaddr_un has a small path limit; don't nest sockets under CODEX_HOME.
    const sockets = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hapi-cx-')); await chmod(sockets, 0o700);
    const token = randomBytes(32).toString('hex');
    const upstream = process.platform === 'win32' ? `ws://127.0.0.1:${await freePort()}` : `unix://${join(sockets, 'engine.sock')}`;
    const upstreamToken = process.platform === 'win32' ? randomBytes(32).toString('hex') : undefined;
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home };
    // Every thread injects its own identity. A launch from another agent must not inherit that root's identity.
    delete env.HAPI_SESSION_ID;
    delete env.HAPI_CODEX_ACCOUNT_ID;
    delete env.HAPI_CODEX_SOURCE_ACCOUNT_ID;
    delete env.HAPI_CODEX_API_KEY;
    delete env.HAPI_CODEX_RESUME_PATH;
    Object.assign(env, account.env);
    env.HAPI_CODEX_ACCOUNT_ID = account.id;
    env.HAPI_CODEX_ACCOUNT_LABEL = account.label;
    env.HAPI_CODEX_ACCOUNT_KIND = account.kind;
    if (migratedResumePath) env.HAPI_CODEX_RESUME_PATH = migratedResumePath;
    let server: ChildProcess | undefined;
    let gateway: Awaited<ReturnType<typeof startCodexGateway>> | undefined;
    let stopping = false;
    let failure: unknown;
    let shutdownPromise: Promise<void> | undefined;
    let startup: Promise<void> = Promise.resolve();
    const operations = new Set<Promise<unknown>>();
    const assertRunning = () => { if (stopping) throw new Error('Codex execution is stopping'); };
    const operation = async <T>(work: () => Promise<T>): Promise<T> => {
        assertRunning();
        const pending = work(); operations.add(pending);
        try { return await pending; } finally { operations.delete(pending); }
    };
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const ending = new Set<SharedCodexRoot>();
    const roots = new Map<string, SharedCodexRoot>();
    const prepared = new Set<SharedCodexRoot>();
    const reservations = new Map<string, Reservation>();
    const runtime: CodexRuntimeRecord = { id, pid: process.pid, marker: getProcessStartMarker(process.pid) ?? '',
        endpoint: '', command: command.command, args: command.args, codexHome: home, hub: configuration.apiUrl, authHash: runtimeAuthHash(), sessions: {} };
    if (!runtime.marker) throw new Error('Cannot verify the runtime process generation');
    let writes = Promise.resolve();
    const persist = () => { writes = writes.catch(() => {}).then(() => saveRuntime(runtime)); return writes; };
    const control = new CodexAppServerClient({ endpoint: upstream, token: upstreamToken, cwd: launch.cwd });
    control.setServerRequestHandler(() => {});
    // An independent observer preserves settings when a root's side-client
    // reconnects: native resume responses omit collaboration mode.
    const nativeSettings = new Map<string, Record<string, unknown>>();
    control.setNotificationHandler((method, params) => {
        if (method !== 'thread/settings/updated') return;
        const threadId = string(record(params).threadId);
        if (!threadId) return;
        const settings = record(record(params).threadSettings);
        nativeSettings.set(threadId, settings);
        // Never interleave unversioned streams while the root is healthy:
        // an older control packet must not replace a newer root notification.
        const root = roots.get(threadId);
        if (root && !root.client.isInitialized()) root.acceptSettings(settings);
    });
    let reconnectingControl = false;
    const reconnectControl = () => {
        if (stopping || reconnectingControl) return;
        reconnectingControl = true;
        void (async () => {
            while (!stopping) {
                try {
                    await initializeSharedClient(control);
                    // Roots remain loaded by their independent side-clients.
                    for (const threadId of roots.keys()) await resumeSharedThread(control, { threadId, excludeTurns: true });
                    return;
                } catch (error) {
                    logger.debug('[Codex shared] control reconnect', error);
                    await new Promise(resolve => setTimeout(resolve, 1_000));
                }
            }
        })().finally(() => { reconnectingControl = false; });
    };

    const shutdown = (error?: unknown): Promise<void> => {
        if (shutdownPromise) return shutdownPromise;
        stopping = true; failure = error;
        if (error) logger.debug('[Codex shared] runtime stopped', error);
        control.setTransportAbandonedHandler(null);
        for (const root of prepared) root.stopAccepting();
        shutdownPromise = (async () => {
            // Close frontend admission first, then drain binding/startup work.
            // No root may materialize after cleanup took its snapshot.
            await gateway?.close().catch(() => {});
            await startup.catch(() => {});
            while (operations.size) await Promise.allSettled([...operations]);
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    Promise.allSettled([...prepared].filter(root => !ending.has(root)).map(root => root.suspend())),
                    new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); })
                ]);
            } finally { clearTimeout(timer); }
            await control.disconnect();
            if (server && server.exitCode === null && server.signalCode === null) {
                if (!await killProcessByChildProcess(server)) throw new Error('Codex engine did not stop; ownership retained for orphan recovery');
            }
            // Release ownership only after the engine is dead, BEFORE inactive
            // reaches the hub. Web may immediately resume through the Runner.
            for (const binding of Object.values(runtime.sessions)) binding.active = false;
            runtime.pendingCreations = [];
            await persist();
        })().catch(error => {
            failure ??= error;
            logger.debug('[Codex shared] shutdown', error);
        }).finally(async () => {
            await Promise.allSettled([...prepared].map(root => root.close(ending.has(root))));
            await rm(sockets, { recursive: true, force: true }).catch(error => logger.debug('[Codex shared] socket cleanup', error));
            finish();
        });
        return shutdownPromise;
    };
    const end = async (root: SharedCodexRoot, nativeArchive = true): Promise<void> => {
        if (!roots.has(root.threadId) || ending.has(root)) return;
        ending.add(root);
        try { if (nativeArchive) await root.client.request('thread/archive', { threadId: root.threadId }); } catch (error) { ending.delete(root); throw error; }
        roots.delete(root.threadId);
        runtime.sessions[root.session.sessionId].active = false; await persist();
        // Let the RPC acknowledgement leave both gateway and hub sockets before detach.
        setTimeout(() => {
            void root.close(true).then(async () => {
                prepared.delete(root);
                await notifyRunnerSessionStarted(root.session.sessionId, { ...root.bootstrap.metadata, lifecycleState: 'archived' });
                if (roots.size === 0 && reservations.size === 0) await shutdown();
            }).catch(error => logger.debug('[Codex shared] root cleanup', error));
        }, 100);
    };
    const prepare = async (cwd: string, existingSessionId?: string, parent?: SharedCodexRoot): Promise<SharedCodexRoot> => {
        assertRunning();
        // Seed the generated title before Shared Codex replays inherited history.
        // A historical change_title item must not replace this fork identity.
        const forkSummary = parent ? buildForkSessionSummary(parent.session.getMetadata()) : undefined;
        const shared = { flavor: 'codex', startedBy: options.startedBy ?? 'terminal', workingDirectory: cwd,
            exportSessionEnv: false, reportStarted: false, metadataOverrides: {
                ...(forkSummary ? { summary: forkSummary } : {}),
                capabilities: {
                    terminal: true,
                    concurrentClients: true,
                    ...(existingSessionId ? { conversationHistory: undefined } : {})
                },
                codexAccountId: account.id,
                codexAccountLabel: account.label,
                codexAccountKind: account.kind,
                ...(parent ? { forkedFrom: parent.session.sessionId } : {})
            }
        } as const;
        // reservedSessionId names one preallocated hub row — single-use. A second
        // create()/fork must mint a fresh row, not re-adopt (#1911 Opus Major).
        const reservedSessionId = takeReservedSessionId(options);
        const bootstrap = existingSessionId
            ? await bootstrapExistingSession({
                ...shared,
                sessionId: existingSessionId,
                // The legacy marker must be readable before bind checks it (#2086).
                requireMetadataFlush: metadata => Boolean(metadata?.capabilities?.conversationHistory) || isPreSharedCodexRow(metadata)
            })
            : await bootstrapSession({
                ...shared,
                reservedSessionId,
                agentState: { controlledByUser: false },
            });
        const root = new SharedCodexRoot(bootstrap, { directory: join(runtimeDirectory(), 'queues'), generation: id, endpoint: upstream, token: upstreamToken,
            modelEnvironment: { CODEX_HOME: home, HAPI_CODEX_ACCOUNT_KIND: account.kind, HAPI_CODEX_API_KEY: account.env?.HAPI_CODEX_API_KEY ?? '' },
            settingsFor: threadId => nativeSettings.get(threadId), create, end });
        prepared.add(root);
        try { assertRunning(); await root.prepare(); assertRunning(); return root; }
        catch (error) { await root.close(!stopping && !existingSessionId); prepared.delete(root); throw error; }
    };
    const reserveRecord = async (root: SharedCodexRoot, threadId: string) => {
        assertRunning();
        if (roots.has(threadId) || Object.entries(runtime.sessions).some(([sid, binding]) => sid !== root.session.sessionId && binding.active && binding.threadId === threadId)) {
            throw new Error('Thread is already being attached in this runtime; retry after it is ready');
        }
        runtime.sessions[root.session.sessionId] = { threadId, namespace: root.bootstrap.sessionInfo.namespace, active: true };
        runtime.pendingCreations = runtime.pendingCreations?.filter(sid => sid !== root.session.sessionId); await persist();
    };
    const reserve = async (root: SharedCodexRoot, threadId: string, newlyAllocated: boolean) => withThreadOwnership(home, threadId, id,
        () => reserveRecord(root, threadId), undefined, newlyAllocated ? 'fresh' : 'owned');
    const bind = async (root: SharedCodexRoot, response: Record<string, unknown>, subscribe: boolean, initialOptions?: SharedLaunchOptions,
        freshThread = false, newlyAllocated = false, allowRetarget = false) => {
        assertRunning();
        const threadId = string(record(response.thread).id);
        if (!threadId) throw new Error('Codex lifecycle response has no thread ID');
        const reserved = runtime.sessions[root.session.sessionId];
        if (reserved && reserved.threadId !== threadId) {
            if (!allowRetarget) throw new Error('Codex retargeted a reserved thread');
            // Recovery from an oversized/stalled native rollout deliberately
            // starts a new thread. Move the preallocated HAPI binding to that
            // fresh native boundary instead of treating it as corruption.
            await withThreadOwnership(home, threadId, id, async () => {}, undefined, 'fresh');
            reserved.threadId = threadId;
        }
        if (!reserved) await reserve(root, threadId, newlyAllocated);
        // No fake user turn/name. Metadata write materializes an empty legacy rollout for native resume.
        await control.request('thread/metadata/update', { threadId, gitInfo: gitInfo(string(record(response.thread).cwd) ?? root.bootstrap.workingDirectory) });
        assertRunning();
        roots.set(threadId, root);
        await root.bind(threadId, response, subscribe);
        // A thread this runtime created (thread/start) starts from zero
        // cumulative usage: seed before activate() opens the input gates, or
        // a prompt released at session-ready starts the first turn with a
        // null baseline that later seeding cannot repair. Forks are
        // excluded: their totals arrive through the app-server's attach-time
        // usage replay.
        if (freshThread) root.seedFreshUsage();
        assertRunning();
        // Cold-resumed threads predate the control connection's automatic
        // new-thread subscription. Subscribe once without changing settings.
        // A recovery thread was just created locally and is already loaded;
        // sending a second resume can make Codex reconstruct a nonexistent
        // paginated source rollout.
        if (!allowRetarget) await control.request('thread/resume', { threadId, excludeTurns: true });
        await root.activate(initialOptions);
        await root.session.flush();
        await persist();
        // The hub's view of the metadata is what the hub kept of it: a hub
        // without the field strips hostStartMarker, and the runner ignores an
        // untracked runner-started webhook that cannot prove its process
        // generation. The marker therefore comes from the local bootstrap.
        await notifyRunnerSessionStarted(root.session.sessionId, { ...(root.session.getMetadata() ?? root.bootstrap.metadata), hostStartMarker: root.bootstrap.metadata.hostStartMarker });
    };
    const create = (method: 'thread/start' | 'thread/fork', params: Record<string, unknown>, parent?: SharedCodexRoot, initialOptions?: SharedLaunchOptions): Promise<SharedCodexRoot> => operation(async () => {
        const root = await prepare(string(params.cwd) ?? launch.cwd, undefined, parent);
        let nativeSucceeded = false;
        try {
            runtime.pendingCreations = [...runtime.pendingCreations ?? [], root.session.sessionId]; await persist();
            const response = record(await root.client.request(method, root.config({ ...params, ...(method === 'thread/fork' ? { deferGoalContinuation: true } : {}) })));
            nativeSucceeded = true;
            await bind(root, response, true, initialOptions, method === 'thread/start', true);
            return root;
        } catch (error) {
            // A timed-out native mutation may have succeeded. Never replay it or kill unrelated roots.
            if (!nativeSucceeded && !isIndeterminateError(error)) {
                runtime.pendingCreations = runtime.pendingCreations?.filter(sid => sid !== root.session.sessionId); await persist();
                prepared.delete(root); await root.close(true);
            }
            else root.session.sendSessionEvent({ type: 'message', message: 'Native thread creation/binding is unconfirmed. Do not retry blindly; inspect the runtime before recovery.' });
            throw error;
        }
    });
    const key = (connection: string, request: Envelope) => `${connection}:${typeof request.id}:${request.id}`;
    const before = (request: Envelope, connection: string): Promise<Envelope> => operation(async () => {
        const params = record(request.params);
        const queueRoot = roots.get(string(params.threadId) ?? '');
        if (queueRoot && ['thread/queue/add', 'thread/queue/update', 'thread/queue/delete',
            'thread/queue/reorder', 'thread/queue/start'].includes(request.method ?? '')) {
            if (request.id === undefined) throw new Error('Queue mutations require a JSON-RPC request ID');
            return { id: request.id, result: await queueRoot.nativeQueueMutation(request.method!, params) };
        }
        if (['thread/revert', 'thread/rollback'].includes(request.method ?? '')) {
            throw new Error('In-place rewind is unavailable with concurrent HAPI clients. Use /fork or Fork at message instead.');
        }
        if (!['thread/start', 'thread/resume', 'thread/fork'].includes(request.method ?? '') || params.ephemeral === true) return request;
        if (request.id === undefined) throw new Error('Lifecycle operations require a JSON-RPC request ID');
        if (params.history || params.path) throw new Error('Use a native thread ID to resume through HAPI');
        const threadId = string(params.threadId);
        let existing = threadId ? roots.get(threadId) : undefined;
        if (threadId && !existing) {
            let candidate = threadId; const visited = new Set<string>();
            for (;;) {
                if (visited.has(candidate)) throw new Error('Invalid native thread ancestry'); visited.add(candidate);
                await withThreadOwnership(home, candidate, id, async () => {});
                const thread = record(record(await control.request('thread/read', { threadId: candidate, includeTurns: false })).thread);
                const parent = string(thread.parentThreadId);
                if (!parent) break;
                existing = roots.get(parent);
                if (existing) break;
                candidate = parent;
            }
            if (candidate !== threadId && !existing) throw new Error('Resume the parent HAPI session before attaching a child agent');
        }
        if (request.method === 'thread/resume' && existing) return { ...request, params: existing.config(params) };
        if (threadId) await withThreadOwnership(home, threadId, id, async () => {});
        const cwd = string(params.cwd) ?? existing?.bootstrap.workingDirectory ?? launch.cwd;
        const root = request.method === 'thread/resume' && threadId
            ? await withThreadOwnership(home, threadId, id, async () => {
                const root = await prepare(cwd, await findColdBinding(home, threadId));
                await reserveRecord(root, threadId); return root;
            }) : await prepare(cwd, undefined, request.method === 'thread/fork' ? existing : undefined);
        try {
            if (request.method !== 'thread/resume') {
                runtime.pendingCreations = [...runtime.pendingCreations ?? [], root.session.sessionId]; await persist();
            }
            reservations.set(key(connection, request), { root, resumeId: request.method === 'thread/resume' ? threadId : undefined });
            return { ...request, params: root.config({ ...params, ...(request.method === 'thread/fork' ? { deferGoalContinuation: true } : {}) }) };
        } catch (error) { prepared.delete(root); await root.close(true); throw error; }
    });
    const after = (request: Envelope, response: Envelope, connection: string): Promise<void | Envelope[]> => operation(async () => {
        const reservation = reservations.get(key(connection, request)); reservations.delete(key(connection, request));
        if (reservation) {
            if (response.error) {
                const binding = runtime.sessions[reservation.root.session.sessionId]; if (binding) binding.active = false;
                runtime.pendingCreations = runtime.pendingCreations?.filter(sid => sid !== reservation.root.session.sessionId);
                await persist(); prepared.delete(reservation.root); await reservation.root.close(true); return;
            }
            await bind(reservation.root, record(response.result), true, undefined, request.method === 'thread/start',
                request.method === 'thread/start' || request.method === 'thread/fork');
        } else if (request.method === 'thread/archive' && !response.error) {
            const root = roots.get(string(record(request.params).threadId) ?? ''); if (root) await end(root, false);
        } else if (request.method === 'thread/queue/delete' && !response.error && record(response.result).deleted === true) {
            const root = roots.get(string(record(request.params).threadId) ?? '');
            const nativeId = string(record(request.params).queuedSubmissionId);
            if (root && nativeId) await root.nativeQueueDeleted(nativeId);
        }
        if (!response.error && ['thread/start', 'thread/resume', 'thread/fork'].includes(request.method ?? '')) {
            const threadId = string(record(record(response.result).thread).id);
            // Native 0.154 resume responses omit collaboration mode. Replay
            // the authoritative settings notification after the response so
            // a newly attached TUI doesn't reset a Web-selected Plan mode.
            return roots.get(threadId ?? '')?.replaySettings();
        }
        return undefined;
    });
    const signal = () => { void shutdown(); };
    abortSignal?.addEventListener('abort', signal, { once: true });
    process.on('SIGTERM', signal); process.on('SIGINT', signal); process.on('SIGHUP', signal);
    startup = (async () => {
        if (abortSignal?.aborted) throw new Error('Codex startup canceled');
        assertRunning();
        server = spawn(command.command, [...command.args, 'app-server', ...launch.serverArgs, '--listen', upstream,
            ...(upstreamToken ? ['--ws-auth', 'capability-token', '--ws-token-sha256', createHash('sha256').update(upstreamToken).digest('hex')] : [])],
            { cwd: launch.cwd, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
        server.stderr?.on('data', data => logger.debug('[Codex shared] app-server', data.toString()));
        server.once('error', error => { void shutdown(error); });
        server.once('exit', (code, sig) => { void shutdown(new Error(`app-server exited (${code}, ${sig})`)); });
        runtime.serverPid = server.pid;
        runtime.serverMarker = server.pid ? getProcessStartMarker(server.pid) ?? undefined : undefined;
        if (!runtime.serverPid || !runtime.serverMarker) throw new Error('Cannot verify app-server generation');
        await persist();
        const deadline = Date.now() + 20_000;
        for (;;) {
            try { await initializeSharedClient(control); break; }
            catch (error) { if (Date.now() > deadline || stopping) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
        }
        assertRunning();
        control.setTransportAbandonedHandler(reconnectControl);
        await checkSharedCapabilities(control);
        assertRunning();
        gateway = await startCodexGateway({ upstream, upstreamToken, path: process.platform === 'win32' ? undefined : join(sockets, 'clients.sock'), token,
            hooks: { before, after, disconnected: connection => {
                for (const [key, reservation] of reservations) {
                    if (!key.startsWith(`${connection}:`)) continue;
                    reservation.root.session.sendSessionEvent({ type: 'message', message: 'Native lifecycle outcome is unknown after transport loss. Do not retry blindly; inspect the shared runtime log.' });
                    logger.debug('[Codex shared] quarantined lifecycle reservation', { runtimeId: id, sessionId: reservation.root.session.sessionId });
                }
            }, control: (method, params) => operation(async () => {
                const sid = string(record(params).sessionId); const root = [...roots.values()].find(root => root.session.sessionId === sid);
                if (!root) throw new Error('Shared session not found');
                if (method === 'hapi/stopSession') { await end(root); return { stopped: true }; }
                if (method === 'hapi/attach') return { threadId: root.threadId };
                throw new Error('Unknown runtime control');
            }) } });
        if (stopping) { await gateway.close(); assertRunning(); }
        runtime.endpoint = gateway.endpoint; if (process.platform === 'win32') runtime.token = token; await persist();
        let root: SharedCodexRoot;
        if (options.resumeLast) {
            const response = record(await control.request('thread/list', { limit: 1, sortKey: 'updated_at', sortDirection: 'desc',
                ...(!options.resumeAll ? { cwd: launch.cwd } : {}) }));
            options.resumeSessionId = string(record(Array.isArray(response.data) ? response.data[0] : undefined).id);
            if (!options.resumeSessionId) throw new Error('No Codex session to resume');
        }
        if (options.resumeSessionId) {
            const threadId = options.resumeSessionId;
            let thread: Record<string, unknown> = {};
            try {
                thread = record(record(await control.request('thread/read', { threadId, includeTurns: false })).thread);
            } catch (error) {
                if (!isResumeTimeoutError(error)) throw error;
                logger.warn(`[Codex shared] Native thread metadata unavailable for ${threadId}; using clean recovery`);
            }
            if (string(thread.parentThreadId)) {
                throw new Error('Cannot cold-resume a child agent independently. Resume its parent HAPI session instead.');
            }
            // Prove ownership before bootstrap can alter an existing HAPI
            // row's hostPid/metadata. Hold the lock until the reservation is durable.
            root = await withThreadOwnership(home, threadId, id, async () => {
                const rolloutPath = string(thread.path) ?? migratedResumePath
                    ?? await findTranscriptPath(join(home, 'sessions'), threadId);
                if (thread.historyMode === 'paginated' || (rolloutPath && await isPaginatedRollout(rolloutPath, threadId))) {
                    // The app-server cannot read unloaded paginated history,
                    // so probing it would fail before resume. Convert it before
                    // the native engine can load the thread and retain a backup.
                    if (!rolloutPath) throw new Error(`Cannot recover paginated Codex rollout ${threadId}: path not found`);
                    const convertedPath = await prepareLegacyRollout(rolloutPath, threadId, { historyRoot: home });
                    const backupPath = await installLegacyRollout(rolloutPath, convertedPath);
                    logger.warn(`[Codex shared] Recovered paginated rollout as legacy history for ${threadId}; backup: ${backupPath}`);
                }
                const existing = options.existingSessionId ?? await findColdBinding(home, threadId);
                const root = await prepare(launch.cwd, existing);
                await reserveRecord(root, threadId); return root;
            });
            const threadModelProvider = !switchingCodexAccount && !launch.threadParams.modelProvider
                ? string(thread.modelProvider)
                : undefined;
            const params = root.config({
                ...launch.threadParams,
                ...(threadModelProvider ? { modelProvider: threadModelProvider } : {}),
                threadId,
                excludeTurns: true
            });
            const recoveryStartParams = (): Record<string, unknown> => {
                const { threadId: _ignoredThreadId, ...startParams } = params;
                if (!launch.threadParams.modelProvider) delete startParams.modelProvider;
                return { ...startParams, threadSource: 'hapi-recovery' };
            };
            let response: Record<string, unknown>;
            let startedRecoveryThread = false;
            const startRecoveryTurn = async (startResponse: Record<string, unknown>): Promise<Record<string, unknown>> => {
                const newThreadId = string(record(record(startResponse).thread).id);
                if (!newThreadId) throw new Error('Recovery thread has no ID');
                await root.client.request('turn/start', {
                    threadId: newThreadId,
                    input: [{
                        type: 'text',
                        text: 'This is a clean continuation of an existing HAPI conversation. The native history was too large to restore. Inspect the current workspace and continue the prior task; do not modify files until the user gives a new instruction.',
                        text_elements: []
                    }],
                    model: launch.threadParams.model,
                    clientUserMessageId: `hapi-recovery-${randomUUID()}`
                });
                return startResponse;
            };
            try {
                const rolloutPath = await findTranscriptPath(join(home, 'sessions'), threadId);
                const rolloutSize = rolloutPath ? (await stat(rolloutPath).catch(() => null))?.size ?? 0 : 0;
                if (rolloutSize > MAX_NATIVE_RESUME_ROLLOUT_BYTES) {
                    logger.warn(`[Codex shared] Native rollout for ${threadId} is ${rolloutSize} bytes; starting a fresh continuation thread`);
                    response = await startRecoveryTurn(record(await root.client.request('thread/start', recoveryStartParams())));
                    startedRecoveryThread = true;
                } else {
                    response = record(await resumeSharedThread(root.client, { ...params, threadId }, !switchingCodexAccount));
                }
            } catch (error) {
                if (isInvalidReasoningIdError(error)) {
                    // The native rollout can contain provider-specific
                    // reasoning IDs.  Retry once with a normalized history so
                    // switching back to an OpenAI-compatible account does
                    // not make an otherwise recoverable session unusable.
                    try {
                        const read = await root.client.request('thread/read', { threadId, includeTurns: true });
                        const history = normalizedResumeHistory(read);
                        if (history.length > 0) {
                            logger.warn(`[Codex shared] Retrying resume with normalized reasoning IDs for ${threadId}`);
                            response = record(await root.client.request('thread/resume', { ...params, history }));
                        } else {
                            throw error;
                        }
                    } catch (normalizedError) {
                        if (!isInvalidReasoningIdError(normalizedError)) throw normalizedError;
                        // Some providers reject the rollout before honoring
                        // the supplied history.  Start a fresh native thread
                        // rather than leaving the HAPI session permanently
                        // unreopenable.  HAPI's persisted transcript remains
                        // intact; only the provider-native continuation
                        // boundary changes.
                        logger.warn(`[Codex shared] Native history incompatible for ${threadId}; starting a fresh thread`);
                        response = record(await root.client.request('thread/start', recoveryStartParams()));
                    }
                } else if (isResumeTimeoutError(error)) {
                    // A provider may stall even below the size threshold when
                    // reconstructing a heavily compacted rollout. Do not make
                    // reopen permanently fail; retain HAPI's transcript and
                    // continue from a clean native boundary.
                    logger.warn(`[Codex shared] Native resume timed out for ${threadId}; starting a fresh continuation thread`);
                    response = await startRecoveryTurn(record(await root.client.request('thread/start', recoveryStartParams())));
                    startedRecoveryThread = true;
                } else {
                // Reopening a HAPI binding also restores its native archive.
                // Only retry an explicit archived rejection, never a transport
                // failure whose resume outcome may be unknown.
                    if (!options.existingSessionId || !(error instanceof Error)
                        || !error.message.startsWith(`session ${threadId} is archived.`)) throw error;
                    await root.client.request('thread/unarchive', { threadId });
                    response = record(await resumeSharedThread(root.client, { ...params, threadId }, !switchingCodexAccount));
                }
            }
            await bind(root, response, false, options, startedRecoveryThread, startedRecoveryThread, startedRecoveryThread);
        } else root = await create('thread/start', { ...launch.threadParams, cwd: launch.cwd }, undefined, options);
        assertRunning();
        onReady?.({ sessionId: root.session.sessionId, runtime });
    })();
    void startup.catch(error => { if (!stopping) void shutdown(error); });
    if (abortSignal?.aborted) void shutdown();
    try {
        await done;
        if (failure) throw failure;
    } finally {
        abortSignal?.removeEventListener('abort', signal);
        process.off('SIGTERM', signal); process.off('SIGINT', signal); process.off('SIGHUP', signal);
    }
}
