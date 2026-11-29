import { queryKeys } from './query-keys'

export type SseConnectInfo = { resumed: boolean }
export type QueryKey = readonly unknown[]

export function getAppSseResyncQueryKeys(
    info: SseConnectInfo,
    isFirstConnect: boolean,
    sessionListSnapshotStarted: boolean
): QueryKey[] {
    if (info.resumed && !isFirstConnect) {
        return []
    }

    return [
        // A not-yet-started snapshot will fetch after this handshake on its own.
        ...(!isFirstConnect || sessionListSnapshotStarted ? [queryKeys.sessions] : []),
        queryKeys.scratchlistSessionIds,
        ['session']
    ]
}
