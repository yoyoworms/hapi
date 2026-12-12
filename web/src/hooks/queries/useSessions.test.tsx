import { createElement, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ApiClient } from '@/api/client'
import type { SessionsResponse, SessionSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { useSessions } from './useSessions'
import { SESSION_LIST_BOOTSTRAP_WAIT_MS, SessionListReadyContext, useSessionListBootstrap } from './sessionListBootstrap'

afterEach(() => {
    cleanup()
    vi.useRealTimers()
})

function row(id: string, at: number): SessionSummary {
    return {
        id, createdAt: 1, lastUserMessageAt: at, updatedAt: at,
        active: false, thinking: false, activeAt: 0, metadata: null,
        metadataVersion: 0, agentStateVersion: 0, todosUpdatedAt: 0,
        todoProgress: null, pendingRequestsCount: 0, pendingRequestKinds: [], pendingRequests: [],
        backgroundTaskCount: 0, futureScheduledMessageCount: 0, nextScheduledAt: null,
        attachedJob: null, attachedJobUpdatedAt: 0,
        model: null, effort: null
    }
}

it('shares the first snapshot between the sidebar and App badge at handshake', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const snapshot = { sessions: [row('a', 100)] }
    const getSessions = vi.fn().mockResolvedValue(snapshot)
    const api = { getSessions } as unknown as ApiClient
    function wrapper({ children }: { children: ReactNode }) {
        return createElement(QueryClientProvider, { client }, children)
    }
    const { result } = renderHook(() => {
        const { ready, release } = useSessionListBootstrap(api)
        const badge = useSessions(api, { bootstrapReady: ready })
        const sidebar = useSessions(api, { bootstrapReady: ready })
        return { badge, sidebar, release }
    }, { wrapper })

    expect(result.current.sidebar.isLoading).toBe(true)
    expect(result.current.badge.isLoading).toBe(true)
    expect(getSessions).not.toHaveBeenCalled()
    act(() => result.current.release())
    await waitFor(() => expect(result.current.sidebar.sessions).toMatchObject(snapshot.sessions))
    expect(result.current.badge.sessions).toBe(result.current.sidebar.sessions)
    expect(getSessions).toHaveBeenCalledTimes(1)
})

it('opens the shared list gate after the bounded REST fallback when SSE never connects', async () => {
    vi.useFakeTimers()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const snapshot = { sessions: [row('a', 100)] }
    const getSessions = vi.fn().mockResolvedValue(snapshot)
    const api = { getSessions } as unknown as ApiClient
    function wrapper({ children }: { children: ReactNode }) {
        const { ready } = useSessionListBootstrap(api)
        return createElement(QueryClientProvider, { client },
            createElement(SessionListReadyContext.Provider, { value: ready }, children))
    }
    const { result } = renderHook(() => useSessions(api), { wrapper })

    await act(async () => { await vi.advanceTimersByTimeAsync(SESSION_LIST_BOOTSTRAP_WAIT_MS - 1) })
    expect(result.current.isLoading).toBe(true)
    expect(getSessions).not.toHaveBeenCalled()

    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(getSessions).toHaveBeenCalledTimes(1)
    expect(result.current.isLoading).toBe(false)
    expect(result.current.sessions).toMatchObject(snapshot.sessions)
})

it('waits for the new hub rather than inheriting an old hub’s bootstrap gate', () => {
    const first = {} as ApiClient
    const second = {} as ApiClient
    const { result, rerender } = renderHook(({ api }) => useSessionListBootstrap(api), {
        initialProps: { api: first }
    })
    act(() => result.current.release())
    expect(result.current.ready).toBe(true)

    rerender({ api: second })
    expect(result.current.ready).toBe(false)
    act(() => result.current.release())
    expect(result.current.ready).toBe(true)
})

it('does not let a delayed REST snapshot undo newer user input from SSE', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const initial = { sessions: [row('b', 200), row('a', 100), row('removed', 50)] }
    client.setQueryData(queryKeys.sessions, initial)
    let resolve!: (response: SessionsResponse) => void
    const getSessions = vi.fn(() => new Promise<SessionsResponse>(done => { resolve = done }))
    const api = { getSessions } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })
    await act(async () => {
        const pending = result.current.refetch()
        client.setQueryData(queryKeys.sessions, { sessions: [row('a', 300), row('b', 200), row('removed', 50)] })
        resolve({ sessions: [row('b', 200), row('a', 100)] })
        await pending
    })
    const data = client.getQueryData<SessionsResponse>(queryKeys.sessions)!
    expect(data.sessions.map(s => s.id)).toEqual(['a', 'b'])
    expect(data.sessions[0]!.lastUserMessageAt).toBe(300)
})

it('discards a cached thinkingRevision across a detected hub restart, even a small positive one (#1717 cold-review round 29)', async () => {
    // `reconcileDelayedListSession`'s zero-exception alone only covers the
    // instant nothing has ticked yet post-restart; a session whose counter
    // already advanced before this tab's first post-restart GET lands
    // needs `hubGeneration` itself to recognize the restart and discard
    // the stale cached revision regardless of its number. Carried on each
    // session row (matching the real wire shape — the hub's `toSessionSummary`
    // stamps it per-row, not only on the response envelope).
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const getSessions = vi.fn()
    const api = { getSessions } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)
    const { result } = renderHook(() => useSessions(api, { enabled: false }), { wrapper })

    getSessions.mockResolvedValueOnce({
        sessions: [{ ...row('a', 100), thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a' }]
    })
    await act(async () => { await result.current.refetch() })

    getSessions.mockResolvedValueOnce({
        sessions: [{ ...row('a', 100), thinking: false, thinkingConfirmed: true, thinkingRevision: 2, hubGeneration: 'process-b' }]
    })
    await act(async () => { await result.current.refetch() })

    const data = client.getQueryData<SessionsResponse>(queryKeys.sessions)!
    expect(data.sessions[0]!.thinking).toBe(false)
    expect(data.sessions[0]!.thinkingRevision).toBe(2)
})

it('detects a hub restart even across an unmount/remount of the hook, not just within one hook instance (#1717 cold-review round 31)', async () => {
    // A connection-level "last generation seen" ref lives as long as the
    // HOOK INSTANCE does. The QueryClient cache it is meant to protect
    // lives as long as the QueryClient does, which outlives an
    // unmount/remount (navigating away and back, or a tree remount). A
    // fresh hook instance's ref starts at `undefined` regardless of what
    // the still-cached row actually holds, so the FIRST post-remount
    // response was always treated as "no restart" even when the cache it
    // is about to compare against is genuinely stale from a prior process.
    // Reading the generation off the cached ROW itself (not a ref) cannot
    // desync this way, because the row has the SAME lifetime as the data
    // it is protecting.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const getSessionsA = vi.fn().mockResolvedValue({
        sessions: [{ ...row('a', 100), thinking: true, thinkingConfirmed: true, thinkingRevision: 47, hubGeneration: 'process-a' }]
    })
    const apiA = { getSessions: getSessionsA } as unknown as ApiClient
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children)

    const first = renderHook(() => useSessions(apiA, { enabled: false }), { wrapper })
    await act(async () => { await first.result.current.refetch() })
    first.unmount()

    const getSessionsB = vi.fn().mockResolvedValue({
        sessions: [{ ...row('a', 100), thinking: false, thinkingConfirmed: true, thinkingRevision: 2, hubGeneration: 'process-b' }]
    })
    const apiB = { getSessions: getSessionsB } as unknown as ApiClient
    const second = renderHook(() => useSessions(apiB, { enabled: false }), { wrapper })
    await act(async () => { await second.result.current.refetch() })

    const data = client.getQueryData<SessionsResponse>(queryKeys.sessions)!
    expect(data.sessions[0]!.thinking).toBe(false)
    expect(data.sessions[0]!.thinkingRevision).toBe(2)
})
