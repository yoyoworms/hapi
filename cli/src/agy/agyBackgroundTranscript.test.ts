import { afterEach, describe, expect, it } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { AgyBackgroundTranscript, agyBackgroundTranscriptPath, type AgyBackgroundEntry } from './agyBackgroundTranscript';

const SESSION_ID = 'c9e39844-7c61-4a62-bbda-9504f09cda3c';
const roots: string[] = [];
const watchers: AgyBackgroundTranscript[] = [];
const entry = (step: number, content: string, extra: object = {}) => ({
    step_index: step, type: 'PLANNER_RESPONSE', status: 'DONE', content, ...extra
});
const lines = (...entries: object[]) => entries.map((e) => JSON.stringify(e) + '\n').join('');

async function setup(initial = '') {
    const root = await mkdtemp(join(tmpdir(), 'hapi-agy-tail-'));
    roots.push(root);
    const path = agyBackgroundTranscriptPath(SESSION_ID, root)!;
    await mkdir(dirname(path), { recursive: true });
    if (initial) await writeFile(path, initial);
    const received: AgyBackgroundEntry[] = [];
    const watcher = new AgyBackgroundTranscript(path, (batch) => received.push(...batch), 60_000);
    watchers.push(watcher);
    await watcher.start();
    return { path, received, watcher };
}

afterEach(async () => {
    for (const watcher of watchers.splice(0)) watcher.stop();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('AgyBackgroundTranscript', () => {
    it('only opens a native UUID under its brain directory', () => {
        expect(agyBackgroundTranscriptPath('../other')).toBeNull();
        expect(agyBackgroundTranscriptPath('agy-conv-new')).toBeNull();
        expect(agyBackgroundTranscriptPath(SESSION_ID, 'brain')).toBe(join('brain', SESSION_ID, '.system_generated', 'logs', 'transcript_full.jsonl'));
    });

    it('does not replay history on resume, then delivers native background reports without another prompt', async () => {
        const { path, watcher, received } = await setup(lines(entry(0, 'old')));
        await watcher.flush();
        expect(received).toEqual([]);
        await appendFile(path, lines(
            entry(1, 'Task finished', { type: 'SYSTEM_MESSAGE' }),
            entry(2, '后台完成 ✅')
        ));
        await watcher.flush();
        await watcher.flush();
        expect(received.map((e) => e.content)).toEqual(['Task finished', '后台完成 ✅']);
    });

    it('checkpoints at the raw answer, retaining a fast completion inside the ACP drain window', async () => {
        const { path, watcher, received } = await setup();
        await watcher.beginTurn();
        await writeFile(path, lines(entry(0, 'STARTED')));
        watcher.observe({ type: 'text', text: 'STARTED' });
        watcher.checkpoint();
        await appendFile(path, lines(entry(1, 'finished', { type: 'SYSTEM_MESSAGE' }), entry(2, 'DONE')));
        await watcher.flush();
        expect(received).toEqual([]);
        await watcher.endTurn();
        expect(received.map((e) => e.content)).toEqual(['finished', 'DONE']);
    });

    it('does not lose a background wakeup written before the foreground checkpoint', async () => {
        const { path, watcher, received } = await setup();
        await watcher.beginTurn();
        await writeFile(path, lines(
            entry(0, 'finished', { type: 'SYSTEM_MESSAGE' }),
            entry(1, '后台在前台回答结束前完成')
        ));
        // The ACP answer checkpoint covers these bytes, but SYSTEM_MESSAGE
        // identifies them as a native background segment and they must still
        // be published when the turn hands the transcript back to the tailer.
        watcher.checkpoint();
        await watcher.endTurn();
        expect(received.map((e) => e.content)).toEqual(['finished', '后台在前台回答结束前完成']);
    });

    it('deduplicates a foreground final response flushed after the answer, but permits a new identical background reply', async () => {
        const { path, watcher, received } = await setup();
        await watcher.beginTurn();
        watcher.observe({ type: 'text', text: 'Done.\nAll good.' });
        watcher.checkpoint();
        await writeFile(path, lines(entry(0, 'Done.\nAll good.')));
        await watcher.endTurn();
        expect(received).toEqual([]);
        await appendFile(path, lines(entry(1, 'finished', { type: 'SYSTEM_MESSAGE' }), entry(2, 'Done.\nAll good.')));
        await watcher.flush();
        expect(received).toHaveLength(2);
    });

    it('deduplicates a native wakeup reply when the same prompt already emitted it over ACP', async () => {
        const { path, watcher, received } = await setup();
        await watcher.beginTurn();
        watcher.observe({ type: 'text', text: 'The task is complete.' });
        watcher.checkpoint();
        // AGY persisted the autonomous notification and final answer during
        // the prompt; its ACP reply already carried the same final text.
        await writeFile(path, lines(
            entry(0, 'Task finished', { type: 'SYSTEM_MESSAGE' }),
            entry(1, 'The task is complete.')
        ));
        await watcher.endTurn();
        expect(received.map((row) => row.content)).toEqual(['Task finished']);

        // The exact same answer from a later, genuinely autonomous wakeup is
        // still surfaced because it did not overlap the foreground prompt.
        await appendFile(path, lines(
            entry(2, 'Another task finished', { type: 'SYSTEM_MESSAGE' }),
            entry(3, 'The task is complete.')
        ));
        await watcher.flush();
        expect(received.map((row) => row.content)).toEqual([
            'Task finished', 'Another task finished', 'The task is complete.'
        ]);
    });

    it('keeps partial UTF-8 bytes until a complete JSONL record arrives, ignoring malformed rows and user echoes', async () => {
        const { path, watcher, received } = await setup();
        const bytes = Buffer.from(lines(entry(0, '完成')));
        const split = bytes.indexOf(Buffer.from('完')) + 1;
        await writeFile(path, bytes.subarray(0, split));
        await watcher.flush();
        expect(received).toEqual([]);
        await appendFile(path, bytes.subarray(split));
        await appendFile(path, 'bad json\nnull\n' + lines(entry(1, 'user', { type: 'USER_INPUT' }), { step_index: '2', type: 'SYSTEM_MESSAGE' }));
        await watcher.flush();
        expect(received.map((e) => e.content)).toEqual(['完成']);
    });

    it('does not emit an unfinished model step and decodes native tool arguments', async () => {
        const { path, watcher, received } = await setup();
        await writeFile(path, lines(entry(0, 'partial', { status: 'RUNNING' })));
        await watcher.flush();
        expect(received).toEqual([]);
        await appendFile(path, lines(entry(0, 'ready', { tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo ok"', IsDaemon: 'false', WaitMsBeforeAsync: '500' } }] })));
        await watcher.flush();
        expect(received[0]).toMatchObject({ content: 'ready', tool_calls: [{ args: { CommandLine: 'echo ok', IsDaemon: false, WaitMsBeforeAsync: 500 } }] });
    });

    it('detects rewrites even when the file grows, without replaying history or delivered messages', async () => {
        const history = entry(0, 'history');
        const report = entry(1, 'report');
        const { path, watcher, received } = await setup(lines(history));
        await appendFile(path, lines(report));
        await watcher.flush();
        await writeFile(path, lines({ ...history, content: 'changed history' }, report, entry(2, 'new report')));
        await watcher.flush();
        expect(received.map((e) => e.content)).toEqual(['report', 'new report']);
    });

    it('delivers failed steps and confirmed background actions, including their later terminal status', async () => {
        const { path, watcher, received } = await setup();
        await writeFile(path, lines(
            entry(0, 'still running', { type: 'GENERIC', status: 'RUNNING' }),
            entry(1, `Tool is running as a background task with task id: ${SESSION_ID}/task-2`, {
                source: 'MODEL', type: 'GENERIC', status: 'RUNNING'
            }),
            entry(2, 'failed wait', { type: 'GENERIC', status: 'ERROR' }),
            entry(3, 'failed model request', { status: 'ERROR' })
        ));
        await watcher.flush();
        expect(received.map((e) => [e.step_index, e.status])).toEqual([[1, 'RUNNING'], [2, 'ERROR'], [3, 'ERROR']]);
        expect(received[0]?.source).toBe('MODEL');
        await appendFile(path, lines(entry(1, 'finished', { type: 'GENERIC' })));
        await watcher.flush();
        await watcher.flush();
        expect(received.map((e) => [e.step_index, e.status])).toEqual([
            [1, 'RUNNING'], [2, 'ERROR'], [3, 'ERROR'], [1, 'DONE']
        ]);
    });

    it('drains more than one read budget before a new foreground turn', async () => {
        const { path, watcher, received } = await setup();
        await writeFile(path, lines(entry(0, 'x'.repeat(1_100_000), { type: 'SYSTEM_MESSAGE' }), entry(1, 'report')));
        await watcher.beginTurn();
        expect(received.at(-1)?.content).toBe('report');
        watcher.checkpoint();
        await watcher.endTurn();
        expect(received).toHaveLength(2);
    });

    it('suppresses replies after Stop, and starts cleanly on the next user turn', async () => {
        const { path, watcher, received } = await setup();
        watcher.suppress();
        await writeFile(path, lines(entry(0, 'cancelled late answer')));
        await watcher.flush();
        await watcher.beginTurn();
        await appendFile(path, lines(entry(1, 'foreground answer')));
        watcher.checkpoint();
        await watcher.endTurn();
        await appendFile(path, lines(entry(2, 'fresh background answer')));
        await watcher.flush();
        expect(received.map((e) => e.content)).toEqual(['fresh background answer']);
    });

    it('cleans up the timer and blocks pending callbacks after shutdown', async () => {
        const { path, watcher, received } = await setup();
        await writeFile(path, lines(entry(0, 'should not send')));
        const pending = watcher.flush();
        watcher.stop();
        await pending;
        await watcher.flush();
        expect(received).toEqual([]);
    });
});
