import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HappyChatProvider } from '@/components/AssistantChat/context'
import { GeneratedImageCard } from '@/components/AssistantChat/messages/ToolMessage'
import { I18nProvider } from '@/lib/i18n-context'
import type { ApiClient } from '@/api/client'
import type { HappyChatContextValue } from '@/components/AssistantChat/context'
import type { GeneratedImageBlock } from '@/chat/types'
import { normalizeAgentRecord } from '@/chat/normalizeAgent'
import { reduceTimeline } from '@/chat/reducerTimeline'
import { filterConciseChatBlocks } from '@/chat/conciseView'
import { buildVisibleChatBlocks } from '@/chat/toolGroups'

function renderCard(options: {
    mimeType: string | null
    locale?: 'en' | 'zh-CN'
    getGeneratedImageBlob?: ReturnType<typeof vi.fn>
    block?: GeneratedImageBlock
}) {
    if (options.locale) {
        localStorage.setItem('hapi-lang', options.locale)
    } else {
        localStorage.removeItem('hapi-lang')
    }

    const getGeneratedImageBlob = options.getGeneratedImageBlob ?? vi.fn(async () => new Blob(['x'], { type: options.mimeType ?? 'image/png' }))
    const api = { getGeneratedImageBlob } as unknown as ApiClient
    const value: HappyChatContextValue = {
        api,
        sessionId: 'session-1',
        metadata: null,
        terminalToolDisplayMode: 'compact',
        showSessionSummaryInChat: false,
        disabled: false,
        onRefresh: () => {},
        hasMoreMessages: false,
        isSyncingTail: false,
        isLoadingMoreMessages: false,
        loadOlderMessagesPreservingScroll: async () => 'loaded',
    }

    render(
        <I18nProvider>
            <HappyChatProvider value={value}>
                <GeneratedImageCard
                    block={{
                        kind: 'generated-image',
                        id: 'block-1',
                        localId: null,
                        createdAt: 1,
                        imageId: 'img-1',
                        fileName: 'clip.mp4',
                        mimeType: options.mimeType,
                        ...options.block,
                    }}
                />
            </HappyChatProvider>
        </I18nProvider>
    )

    return { getGeneratedImageBlob }
}

describe('GeneratedImageCard video fetch', () => {
    it.each([
        { toolName: 'display_video', mimeType: 'video/mp4', button: 'Load video' },
        { toolName: 'display_image', mimeType: 'image/png', button: null },
        { toolName: 'display_media', mimeType: 'audio/wav', button: 'Load audio' }
    ])('renders a replayed $toolName card without another user prompt', async ({ toolName, mimeType, button }) => {
        const wire = [
            { type: 'message', message: 'Waiting for the background task.' },
            { type: 'message', message: 'The preview is ready.' },
            { type: 'tool-call', callId: 'agy-wakeup-1-0', name: `mcp__hapi__${toolName}`,
                input: { path: 'D:/preview', title: 'Preview' }, status: 'completed' },
            { type: 'tool-call-result', callId: 'agy-wakeup-1-0', output: 'Displayed media: Preview' },
            { type: 'generated-image', imageId: 'background-media', fileName: 'Preview', mimeType,
                id: 'media-message', source: { ingress: 'mcp', toolName } },
            { type: 'message', message: 'Background task completed.' }
        ]
        const messages = wire.map((data, index) =>
            normalizeAgentRecord(`row-${index}`, null, index + 1, { type: 'codex', data })!
        )
        const { blocks } = reduceTimeline(messages, {
            permissionsById: new Map(), groups: new Map(), consumedGroupIds: new Set(),
            titleChangesByToolUseId: new Map(), emittedTitleChangeToolUseIds: new Set()
        })
        for (const concise of [false, true]) {
            const visible = buildVisibleChatBlocks(concise ? filterConciseChatBlocks(blocks) : blocks, {
                hasMoreMessages: false, groupingMode: 'classified'
            })
            expect(visible.filter((block) => block.kind === 'generated-image')).toEqual([
                expect.objectContaining({ imageId: 'background-media', mimeType, source: { ingress: 'mcp', toolName } })
            ])
        }
        const mediaBlock = blocks.find((block): block is GeneratedImageBlock => block.kind === 'generated-image')!
        const { getGeneratedImageBlob } = renderCard({ mimeType, block: mediaBlock })
        if (button) fireEvent.click(screen.getByRole('button', { name: button }))
        await waitFor(() => expect(getGeneratedImageBlob).toHaveBeenCalledWith('session-1', 'background-media'))
        if (mimeType.startsWith('video/')) expect(document.querySelector('video[controls]')).toBeInTheDocument()
        if (mimeType.startsWith('audio/')) expect(document.querySelector('audio[controls]')).toBeInTheDocument()
    })

    it('labels displayed images in English without implying AI generation', () => {
        renderCard({ mimeType: 'image/png', locale: 'en' })

        expect(screen.getByText('Displayed image: clip.mp4')).toBeInTheDocument()
        expect(screen.queryByText(/Generated image/)).not.toBeInTheDocument()
    })

    it('localizes the displayed image label in Chinese', () => {
        renderCard({ mimeType: 'image/png', locale: 'zh-CN' })

        expect(screen.getByText('展示图片：clip.mp4')).toBeInTheDocument()
        expect(screen.queryByText(/Generated image/)).not.toBeInTheDocument()
    })

    it('does not call the API for an untouched video card', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4' })

        expect(screen.getByRole('button', { name: 'Load video' })).toBeInTheDocument()
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(getGeneratedImageBlob).not.toHaveBeenCalled()
    })

    it('fetches the blob after the user clicks Load video', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'video/mp4' })

        fireEvent.click(screen.getByRole('button', { name: 'Load video' }))

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith('session-1', 'img-1')
        })
    })

    it('still fetches images on mount', async () => {
        const { getGeneratedImageBlob } = renderCard({ mimeType: 'image/png' })

        await waitFor(() => {
            expect(getGeneratedImageBlob).toHaveBeenCalledWith('session-1', 'img-1')
        })
    })

    it('loads audio on demand and renders controls', async () => {
        renderCard({ mimeType: 'audio/wav' })

        fireEvent.click(screen.getByRole('button', { name: 'Load audio' }))

        await waitFor(() => {
            expect(document.querySelector('audio[controls]')).toBeInTheDocument()
        })
    })

    it('loads unknown files on demand and renders a download link', async () => {
        renderCard({ mimeType: 'application/octet-stream' })

        const prepareButton = screen.getByRole('button', { name: 'Prepare download' })
        expect(prepareButton.closest('[data-hapi-generated-media-id]')).toHaveAttribute('data-hapi-generated-media-id', 'img-1')
        expect(prepareButton).toHaveAttribute('data-hapi-generated-media-download', 'true')
        fireEvent.click(prepareButton)

        await waitFor(() => {
            expect(screen.getByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('download', 'clip.mp4')
        })
        expect(screen.getByRole('link', { name: /Download clip\.mp4/ }).closest('[data-hapi-generated-media-id]')).toHaveAttribute('data-hapi-generated-media-loaded', 'true')
        expect(screen.getByRole('link', { name: /Download clip\.mp4/ })).toHaveAttribute('data-hapi-generated-media-download', 'true')
    })
})
