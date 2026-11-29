import { describe, expect, it } from 'vitest'
import { queryKeys } from './query-keys'
import { getAppSseResyncQueryKeys } from './sseResync'

describe('getAppSseResyncQueryKeys', () => {
    it('refreshes scratchlist membership after a non-resumed reconnect', () => {
        expect(getAppSseResyncQueryKeys({ resumed: false }, false, false)).toEqual([
            queryKeys.sessions,
            queryKeys.scratchlistSessionIds,
            ['session']
        ])
    })

    it('does not force a full resync when a reconnect was replayed', () => {
        expect(getAppSseResyncQueryKeys({ resumed: true }, false, true)).toEqual([])
    })

    it('does not refetch a list snapshot that has not started on the first connection', () => {
        expect(getAppSseResyncQueryKeys({ resumed: false }, true, false)).toEqual([
            queryKeys.scratchlistSessionIds,
            ['session']
        ])
    })

    it('resyncs the list on first connection if the fallback snapshot already started', () => {
        expect(getAppSseResyncQueryKeys({ resumed: false }, true, true)).toEqual([
            queryKeys.sessions,
            queryKeys.scratchlistSessionIds,
            ['session']
        ])
    })
})
