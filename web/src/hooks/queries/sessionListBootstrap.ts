import { createContext, useCallback, useEffect, useState } from 'react'
import type { ApiClient } from '@/api/client'

// Start the initial snapshot after the live subscription when possible, but
// don't hold up the list for a slow or unavailable EventSource.
export const SESSION_LIST_BOOTSTRAP_WAIT_MS = 350
export const SessionListReadyContext = createContext(true)

export function useSessionListBootstrap(api: ApiClient | null) {
    const [releasedFor, setReleasedFor] = useState<ApiClient | null>(null)
    const ready = releasedFor === api
    const release = useCallback(() => setReleasedFor(api), [api])

    useEffect(() => {
        if (ready) return
        if (!api) {
            release()
            return
        }
        const timer = setTimeout(release, SESSION_LIST_BOOTSTRAP_WAIT_MS)
        return () => clearTimeout(timer)
    }, [api, ready, release])

    return { ready, release }
}
