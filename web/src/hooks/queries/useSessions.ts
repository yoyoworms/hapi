import { useContext } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { compareSessionSummaries, mergeReadState } from '@hapi/protocol'
import type { ApiClient } from '@/api/client'
import type { SessionsResponse, SessionSummary } from '@/types/api'
import { queryKeys } from '@/lib/query-keys'
import { reconcileAttachedJobsFromCache } from './reconcileAttachedJobs'
import { SessionListReadyContext } from './sessionListBootstrap'

export type UseSessionsOptions = {
    enabled?: boolean
    bootstrapReady?: boolean
}

const EMPTY_SESSIONS: SessionSummary[] = []

// Session summaries are kept current by the global SSE stream, which patches
// the React Query cache as lifecycle events arrive.  The REST query is mainly
// a cold-start and recovery path.  A longer freshness window prevents every
// route remount (there are several observers on a session page) from issuing
// another full /api/sessions request while still allowing explicit refetches
// and SSE invalidations to recover missed events.
export const SESSION_LIST_STALE_TIME_MS = 15_000

export function useSessions(api: ApiClient | null, options: UseSessionsOptions = {}): {
    sessions: SessionSummary[]
    isLoading: boolean
    error: string | null
    refetch: () => Promise<unknown>
} {
    const queryClient = useQueryClient()
    const contextReady = useContext(SessionListReadyContext)
    const ready = options.bootstrapReady ?? contextReady
    const enabled = Boolean(api) && (options.enabled ?? true)
    const query = useQuery({
        queryKey: queryKeys.sessions,
        queryFn: async ({ signal }) => {
            if (!api) {
                throw new Error('API unavailable')
            }
            const response = await api.getSessions(signal)
            // SSE may have delivered newer input while this GET was in flight.
            // Retain its monotonic ordering clock, not deleted rows or stale data.
            const current = queryClient.getQueryData<SessionsResponse>(queryKeys.sessions)
            const cached = new Map(current?.sessions.map(s => [s.id, s]))
            const withClocks: SessionsResponse = {
                ...response,
                sessions: response.sessions.map(session => {
                    const prior = cached.get(session.id)
                    return { ...session,
                        lastUserMessageAt: Math.max(prior?.lastUserMessageAt ?? 0, session.lastUserMessageAt ?? 0) || undefined,
                        contentRevision: Math.max(prior?.contentRevision ?? 0, session.contentRevision ?? 0),
                        readState: mergeReadState(prior?.readState, session.readState)
                    }
                }).sort(compareSessionSummaries)
            }
            return reconcileAttachedJobsFromCache(withClocks, current)
        },
        enabled: enabled && ready,
        staleTime: SESSION_LIST_STALE_TIME_MS,
        refetchOnReconnect: false,
    })

    return {
        sessions: query.data?.sessions ?? EMPTY_SESSIONS,
        isLoading: query.isLoading || (enabled && !ready && query.isPending),
        error: query.error instanceof Error ? query.error.message : query.error ? 'Failed to load sessions' : null,
        refetch: query.refetch,
    }
}
