import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    psList: vi.fn(),
    listWindowsProcessesWithCommandLine: vi.fn(),
    killProcess: vi.fn(),
}))

vi.mock('ps-list', () => ({ default: mocks.psList }))
vi.mock('@/runner/orphanReap', () => ({
    listWindowsProcessesWithCommandLine: mocks.listWindowsProcessesWithCommandLine,
}))
vi.mock('@/utils/process', () => ({ killProcess: mocks.killProcess }))

import { findAllHappyProcesses, findRunawayHappyProcesses } from './doctor'

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

describe('doctor process discovery', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' })
        mocks.listWindowsProcessesWithCommandLine.mockResolvedValue([
            {
                pid: 35908,
                name: 'hapi.exe',
                cmd: 'C:\\hapi.exe runner start-sync',
                startMarker: null,
            },
            {
                pid: 19048,
                name: 'hapi.exe',
                cmd: 'C:\\hapi.exe claude --started-by runner --existing-session-id session-1',
                startMarker: null,
            },
            {
                pid: 24572,
                name: 'pwsh.exe',
                cmd: 'pwsh.exe -Command "hapi --version"',
                startMarker: null,
            },
        ])
    })

    afterEach(() => {
        if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform)
    })

    it('uses the Windows CIM snapshot and identifies the runner in compiled-CLI environments', async () => {
        const processes = await findAllHappyProcesses()

        expect(processes).toEqual([
            { pid: 35908, command: 'C:\\hapi.exe runner start-sync', type: 'runner' },
            { pid: 19048, command: 'C:\\hapi.exe claude --started-by runner --existing-session-id session-1', type: 'runner-spawned-session' },
        ])
        expect(mocks.listWindowsProcessesWithCommandLine).toHaveBeenCalledOnce()
        expect(mocks.psList).not.toHaveBeenCalled()
    })

    it('includes the live Windows runner in runaway-process discovery', async () => {
        const processes = await findRunawayHappyProcesses()

        expect(processes.map(({ pid }) => pid)).toEqual([35908, 19048])
        expect(mocks.listWindowsProcessesWithCommandLine).toHaveBeenCalledOnce()
    })
})
