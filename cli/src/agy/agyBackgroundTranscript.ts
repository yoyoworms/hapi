import { open, type FileHandle } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { logger } from '@/ui/logger';
import type { AgentMessage } from '@/agent/types';
import { extractAgyBackgroundTaskId } from './agyReactiveWakeup';

export type AgyBackgroundEntry = {
    step_index: number;
    type: string;
    status: string;
    source?: string;
    content?: string;
    tool_calls?: { name: string; args: Record<string, unknown> }[];
    model?: string;
};

const READ_SIZE = 256 * 1024;
const READ_BUDGET = 1024 * 1024;
const MAX_LINE_SIZE = 8 * 1024 * 1024;
const RECENT_STEPS = 4096;

export function agyBackgroundTranscriptPath(sessionId: string, brainDir = join(homedir(), '.gemini', 'antigravity-cli', 'brain')): string | null {
    // A native id is a directory name, never a path supplied by the agent.
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)) return null;
    return join(brainDir, sessionId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function parseEntry(line: string): AgyBackgroundEntry | null {
    try {
        const value = JSON.parse(line);
        if (!value || !Number.isSafeInteger(value.step_index) || value.step_index < 0
            || typeof value.type !== 'string' || typeof value.status !== 'string') return null;
        const calls = Array.isArray(value.tool_calls) ? value.tool_calls.flatMap((call: unknown) => {
            if (!call || typeof call !== 'object') return [];
            const { name, args } = call as Record<string, unknown>;
            if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) return [];
            // Unlike ACP, native transcript arguments are individually JSON encoded.
            const decoded = Object.fromEntries(Object.entries(args).map(([key, arg]) => {
                if (typeof arg !== 'string') return [key, arg];
                try { return [key, JSON.parse(arg)]; } catch { return [key, arg]; }
            }));
            return [{ name, args: decoded }];
        }) : undefined;
        return {
            step_index: value.step_index, type: value.type, status: value.status,
            ...(typeof value.source === 'string' ? { source: value.source } : {}),
            ...(typeof value.content === 'string' ? { content: value.content } : {}),
            ...(typeof value.model === 'string' ? { model: value.model } : {}),
            ...(calls ? { tool_calls: calls } : {})
        };
    } catch { return null; }
}

/**
 * AGY >=1.5.1 deliberately stops ACP notifications at the prompt reply, even
 * though native background tasks still wake its model. Tail only this native
 * conversation's log to deliver those already-generated replies, without a
 * synthetic user prompt or an extra model request.
 */
export class AgyBackgroundTranscript {
    private offset = 0;
    private partial = Buffer.alloc(0);
    private discardLine = false;
    private anchor = Buffer.alloc(0);
    private paused = false;
    private suppressed = false;
    private stopped = false;
    private coveredThrough = 0;
    private baselineStep = -1;
    private retiredStep = -1;
    private readonly seen = new Map<string, number>();
    private foregroundText = '';
    private foregroundTurnOpen = false;
    private backgroundSegment = false;
    private backgroundSegmentOverlappedForeground = false;
    private timer: ReturnType<typeof setInterval> | null = null;
    private reading: Promise<void> = Promise.resolve();

    constructor(
        private readonly path: string,
        private readonly onEntries: (entries: AgyBackgroundEntry[]) => void,
        private readonly pollIntervalMs = 1000
    ) {}

    async start(): Promise<void> {
        await this.seed();
        if (this.stopped) return;
        this.timer = setInterval(() => { void this.flush(); }, this.pollIntervalMs);
        this.timer.unref?.();
    }

    /** Drain completed background output before handing the stream back to ACP. */
    async beginTurn(): Promise<void> {
        if (this.suppressed) await this.seed();
        else {
            // Drain a fixed snapshot in bounded reads, so a large tool result
            // cannot leave its following answer behind the next ACP checkpoint.
            let target = this.offset;
            try { target = statSync(this.path).size; } catch { /* Not created yet. */ }
            do {
                const before = this.offset;
                await this.flush();
                if (this.offset === before) break;
            } while (this.offset < target && !this.stopped && !this.suppressed);
        }
        this.paused = true;
        this.suppressed = false;
        this.foregroundText = '';
        this.backgroundSegment = false;
        this.backgroundSegmentOverlappedForeground = false;
        this.foregroundTurnOpen = true;
    }

    observe(message: AgentMessage): void {
        if (message.type === 'text' && !message.live) {
            this.foregroundText = `${this.foregroundText}\n${message.text}`.slice(-MAX_LINE_SIZE);
        }
    }

    /** Synchronous snapshot at the raw ACP answer, BEFORE its late-output drain. */
    checkpoint(): void {
        try { this.coveredThrough = statSync(this.path).size; } catch { /* Not created yet. */ }
    }

    async endTurn(): Promise<void> {
        this.paused = false;
        await this.flush();
        this.foregroundTurnOpen = false;
    }

    /** Stop must suppress late native replies too, even with no ACP prompt open. */
    suppress(): void {
        this.suppressed = true;
        this.paused = true;
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    get canReceiveBackground(): boolean {
        return !this.stopped && !this.paused && !this.suppressed;
    }

    flush(): Promise<void> {
        // Never overlap reads, including an explicit foreground/background handoff.
        this.reading = this.reading.then(async () => {
            if (this.stopped || this.paused || this.suppressed) return;
            try { await this.read(); } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    logger.debug('[agy-acp] background transcript unavailable', error);
                }
            }
        });
        return this.reading;
    }

    private async seed(): Promise<void> {
        // Resume starts at EOF, never replaying an existing conversation. Read a
        // bounded suffix only, also establishing the step floor for log rewrites.
        let file: FileHandle | undefined;
        try {
            file = await open(this.path, 'r');
            const size = (await file.stat()).size;
            const suffix = Buffer.alloc(Math.min(size, READ_SIZE));
            const { bytesRead } = await file.read(suffix, 0, suffix.length, size - suffix.length);
            const data = suffix.subarray(0, bytesRead);
            for (const line of data.toString('utf8').split('\n')) {
                const entry = parseEntry(line);
                if (entry) this.baselineStep = Math.max(this.baselineStep, entry.step_index);
            }
            this.offset = size;
            this.coveredThrough = size;
            this.discardLine = size > 0 && data.at(-1) !== 0x0a;
            this.partial = Buffer.alloc(0);
            this.anchor = data.subarray(Math.max(0, data.length - 128));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.debug('[agy-acp] could not seed background transcript', error);
            }
        } finally { await file?.close(); }
    }

    private async read(): Promise<void> {
        const file = await open(this.path, 'r');
        try {
            const size = (await file.stat()).size;
            const check = Buffer.alloc(this.anchor.length);
            if (this.offset >= check.length) await file.read(check, 0, check.length, this.offset - check.length);
            if (size < this.offset || !check.equals(this.anchor)) {
                // AGY can replace/rewrite the log. Step identities survive that;
                // offsets do not. Never replay seeded history or delivered steps.
                this.offset = 0;
                this.coveredThrough = 0;
                this.partial = Buffer.alloc(0);
                this.discardLine = false;
                this.anchor = Buffer.alloc(0);
            }
            const entries: AgyBackgroundEntry[] = [];
            const end = Math.min(size, this.offset + READ_BUDGET);
            while (this.offset < end && !this.stopped && !this.paused && !this.suppressed) {
                const chunk = Buffer.alloc(Math.min(READ_SIZE, end - this.offset));
                const { bytesRead } = await file.read(chunk, 0, chunk.length, this.offset);
                if (bytesRead === 0) break;
                const data = chunk.subarray(0, bytesRead);
                const from = this.offset;
                this.offset += bytesRead;
                this.anchor = Buffer.concat([this.anchor, data]).subarray(-128);
                let start = 0;
                for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, start)) {
                    const line = Buffer.concat([this.partial, data.subarray(start, newline)]);
                    if (!this.discardLine && line.length <= MAX_LINE_SIZE) {
                        const entry = parseEntry(line.toString('utf8'));
                        if (entry) this.accept(entry, from + newline + 1, entries);
                    }
                    this.partial = Buffer.alloc(0);
                    this.discardLine = false;
                    start = newline + 1;
                }
                if (!this.discardLine) {
                    this.partial = Buffer.concat([this.partial, data.subarray(start)]);
                    if (this.partial.length > MAX_LINE_SIZE) {
                        this.partial = Buffer.alloc(0);
                        this.discardLine = true;
                    }
                }
            }
            if (entries.length && !this.stopped && !this.suppressed) this.onEntries(entries);
        } finally { await file.close(); }
    }

    private accept(entry: AgyBackgroundEntry, endOffset: number, entries: AgyBackgroundEntry[]): void {
        if (entry.step_index <= Math.max(this.baselineStep, this.retiredStep)) return;
        if (entry.status !== 'DONE' && entry.status !== 'ERROR'
            && !(entry.status === 'RUNNING' && extractAgyBackgroundTaskId(entry.content))) return;
        const key = `${entry.step_index}:${entry.type}:${entry.status}`;
        if (this.seen.has(key)) return;
        this.seen.set(key, entry.step_index);
        if (this.seen.size > RECENT_STEPS) {
            const first = this.seen.entries().next().value!;
            this.seen.delete(first[0]);
            this.retiredStep = Math.max(this.retiredStep, first[1]);
        }
        // A native background wakeup starts with SYSTEM_MESSAGE. It can be
        // persisted while the foreground ACP request is still answering, so
        // its bytes may be at or before the foreground checkpoint. Keep that
        // segment even when the offset is covered; otherwise checkpoint()
        // permanently marks the wakeup as seen and the report only appears
        // when agy replays it for the next prompt. User/history rows delimit
        // the segment again, so a later foreground response can still be
        // deduplicated against the ACP text.
        if (entry.type === 'USER_INPUT' || entry.type === 'CONVERSATION_HISTORY') {
            this.backgroundSegment = false;
            this.backgroundSegmentOverlappedForeground = false;
            return;
        }
        if (entry.type === 'SYSTEM_MESSAGE') {
            this.backgroundSegment = true;
            this.backgroundSegmentOverlappedForeground = this.foregroundTurnOpen;
        }
        if (endOffset <= this.coveredThrough && !this.backgroundSegment) return;
        // A final foreground response may be flushed to disk after the ACP
        // answer. Suppress that delayed copy even when a native wakeup marker
        // preceded it during the same prompt (agy can surface one completion
        // over both ACP and its transcript). A later autonomous notification
        // remains a distinct reply even when its text is identical.
        const text = entry.content?.replace(/\s+/g, ' ').trim();
        if (entry.type === 'PLANNER_RESPONSE'
            && (!this.backgroundSegment || this.backgroundSegmentOverlappedForeground) && text
            && this.foregroundText.replace(/\s+/g, ' ').includes(text)) return;
        entries.push(entry);
    }
}
