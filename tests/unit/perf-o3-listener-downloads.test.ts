/**
 * Resource use of the update listener's storage-backed downloads.
 *
 * Every blob behind a pointer document exceeds INLINE_UPDATE_LIMIT, and a
 * tab resuming after hours offline receives all the pointers written
 * meanwhile in one delivery. Firestore and Storage are faked at the SDK
 * boundary; downloads are held open and settled by the tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

interface Download { path: string; succeed: (bytes: Uint8Array) => void; fail: (code: string) => void }

const rec = vi.hoisted(() => ({
    deliver: null as ((snapshot: unknown) => void) | null,
    /** Downloads started and not settled yet, oldest first */
    open: [] as Download[],
    /** Every path ever requested */
    started: [] as string[],
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        collection: vi.fn(() => ({})),
        query: vi.fn(() => ({})),
        orderBy: vi.fn(() => ({})),
        startAfter: vi.fn(() => ({})),
        getDocFromServer: vi.fn(async () => ({ exists: () => true })),
        onSnapshot: vi.fn((_q: unknown, next: (s: unknown) => void) => {
            rec.deliver = next;
            return () => undefined;
        }),
    };
});

vi.mock('@firebase/storage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/storage')>();
    return {
        ...actual,
        ref: vi.fn((_s: unknown, path: string) => ({ path })),
        getBytes: vi.fn((r: { path: string }) => new Promise((resolve, reject) => {
            rec.started.push(r.path);
            const entry: Download = {
                path: r.path,
                succeed: bytes => { rec.open.splice(rec.open.indexOf(entry), 1); resolve(bytes.slice().buffer); },
                fail: code => {
                    rec.open.splice(rec.open.indexOf(entry), 1);
                    reject(Object.assign(new Error(code), { code }));
                },
            };
            rec.open.push(entry);
        })),
    };
});

import * as Y from 'yjs';
import { Bytes, getDocFromServer } from '@firebase/firestore';
import { createUpdateListener, type SyncContext } from '../../src/sync';
import { aggregateClockEnds, extractClockEnds } from '../../src/update-metadata';

let nextId = 0;

/** Delivers update documents the way one onSnapshot callback does. */
function deliver(docs: Record<string, unknown>[]): void {
    rec.deliver!({
        size: docs.length,
        docChanges: () => docs.map(data => {
            const id = `doc-${nextId++}`;
            return { type: 'added', doc: { id, ref: { id }, metadata: { hasPendingWrites: false }, data: () => data } };
        }),
    });
}

const pointer = (path: string, u: Uint8Array) => ({
    updateStoragePath: path, createdBy: 'peer', ...aggregateClockEnds(extractClockEnds(u)),
});

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function attach(doc: Y.Doc, corrupted: string[] = []): () => void {
    return createUpdateListener({
        db: {}, storage: {}, path: 'docs/a', doc, uid: 'me', maxUpdatesThreshold: 1000, isDestroyed: () => false,
        onCorruptedDocument: (id: string) => corrupted.push(id),
    } as unknown as SyncContext);
}

/** One update per word, all by the same client, each depending on the last. */
function typed(words: string[]): Uint8Array[] {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    for (const w of words) doc.getText('t').insert(doc.getText('t').length, w);
    return updates;
}

beforeEach(() => {
    rec.deliver = null;
    rec.open = [];
    rec.started = [];
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('update listener storage-backed downloads', () => {
    it('does not keep the inline updates of a delivery alive while its blob downloads', async () => {
        setFlagsFromString('--expose_gc');
        const gc = runInNewContext('gc') as () => void;
        const doc = new Y.Doc();
        attach(doc);

        const [big] = typed(['big']);
        const inlineRef = (() => {
            const [u] = typed(['small']);
            const data = { update: Bytes.fromUint8Array(u), createdBy: 'other', ...aggregateClockEnds(extractClockEnds(u)) };
            deliver([pointer('big', big), data]);
            return new WeakRef(data);
        })();
        expect(doc.getText('t').toString()).toBe('small');

        await new Promise(resolve => setTimeout(resolve, 0));
        gc();

        expect(rec.open.map(d => d.path)).toEqual(['big']);
        expect(inlineRef.deref()).toBeUndefined();
        // The download itself still lands
        rec.open[0].succeed(big);
        await flush();
        expect(doc.getText('t').toString()).toContain('big');
    });

    it('bounds how many blobs of one delivery are in memory at a time', async () => {
        const doc = new Y.Doc();
        attach(doc);
        const words = Array.from({ length: 12 }, (_, i) => `w${i} `);
        const updates = typed(words);
        const blobs = new Map(updates.map((u, i) => [`big-${i}`, u]));

        deliver(updates.map((u, i) => pointer(`big-${i}`, u)));
        await flush();

        let peak = 0;
        while (rec.open.length > 0) {
            peak = Math.max(peak, rec.open.length);
            const { path, succeed } = rec.open[0];
            succeed(blobs.get(path)!);
            await flush();
        }

        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(4);
        // Oldest first, each once, and nothing is lost
        expect(rec.started).toEqual(updates.map((_u, i) => `big-${i}`));
        expect(doc.getText('t').toString()).toBe(words.join(''));
        expect(doc.store.pendingStructs).toBeNull();
    });

    it('lets the other downloads go on while some keep failing', async () => {
        vi.useFakeTimers();
        const doc = new Y.Doc();
        const corrupted: string[] = [];
        const stop = attach(doc, corrupted);
        // One independent update per client; the first six are unreadable
        const updates = Array.from({ length: 10 }, (_, i) => typed([`<${i}>`])[0]);

        deliver(updates.map((u, i) => pointer(`big-${i}`, u)));
        for (let round = 0; round < 12; round++) {
            await flush();
            for (const { path, succeed, fail } of [...rec.open]) {
                const i = Number(path.slice('big-'.length));
                if (i < 6) fail('storage/unauthorized');
                else succeed(updates[i]);
            }
        }

        const text = doc.getText('t').toString();
        for (let i = 6; i < 10; i++) expect(text).toContain(`<${i}>`);
        expect(corrupted).toEqual([]);
        stop();
        await vi.runAllTimersAsync();
        expect(rec.open).toEqual([]);
    });

    it('drops a queued download once the doc got the update another way', async () => {
        const doc = new Y.Doc();
        attach(doc);
        const updates = Array.from({ length: 6 }, (_, i) => typed([`<${i}>`])[0]);

        deliver(updates.map((u, i) => pointer(`big-${i}`, u)));
        await flush();
        const applied: unknown[] = [];
        // A fold holding all of them arrives through the snapshot listener
        for (const u of updates) Y.applyUpdate(doc, u, 'fold');
        doc.on('afterTransaction', (tr: Y.Transaction) => applied.push(tr.origin));
        while (rec.open.length > 0) {
            rec.open[0].succeed(updates[Number(rec.open[0].path.slice('big-'.length))]);
            await flush();
        }

        expect(rec.started).toEqual(['big-0', 'big-1', 'big-2', 'big-3']);
        // The blobs that were already on their way are not decoded either
        expect(applied).toEqual([]);
    });

    it('does not ask the server about a reclaimed blob once the doc holds its update', async () => {
        vi.mocked(getDocFromServer).mockClear();
        const doc = new Y.Doc();
        const corrupted: string[] = [];
        attach(doc, corrupted);
        const [held, lost] = [typed(['held'])[0], typed(['lost'])[0]];
        vi.spyOn(console, 'error').mockImplementation(() => undefined);

        deliver([pointer('held', held), pointer('lost', lost)]);
        await flush();
        Y.applyUpdate(doc, held, 'fold');
        rec.open[0].fail('storage/object-not-found');
        await flush();
        expect(getDocFromServer).not.toHaveBeenCalled();
        expect(corrupted).toEqual([]);

        // A blob missing behind a live pointer the doc lacks is still reported
        rec.open[0].fail('storage/object-not-found');
        await flush();
        expect(getDocFromServer).toHaveBeenCalledTimes(1);
        expect(corrupted).toHaveLength(1);
    });

    it('starts no queued download after the listener stopped', async () => {
        const doc = new Y.Doc();
        const stop = attach(doc);
        const updates = Array.from({ length: 6 }, (_, i) => typed([`<${i}>`])[0]);

        deliver(updates.map((u, i) => pointer(`big-${i}`, u)));
        await flush();
        stop();
        while (rec.open.length > 0) {
            rec.open[0].succeed(updates[0]);
            await flush();
        }

        expect(rec.started).toHaveLength(4);
        expect(doc.getText('t').toString()).toBe('');
    });

    it('does not wait out a retry backoff after the listener stopped', async () => {
        vi.useFakeTimers();
        const doc = new Y.Doc();
        const stop = attach(doc);
        deliver([pointer('big', typed(['big'])[0])]);
        // Up to the fifth failure, which backs off for 3.2 seconds
        for (let attempt = 1; attempt <= 5; attempt++) {
            await vi.advanceTimersByTimeAsync(2_000);
            rec.open[0].fail('storage/retry-limit-exceeded');
        }
        await vi.advanceTimersByTimeAsync(100);
        expect(vi.getTimerCount()).toBe(1);

        stop();
        await vi.advanceTimersByTimeAsync(500);

        expect(vi.getTimerCount()).toBe(0);
        expect(rec.started).toHaveLength(5);
    });

    it('retries a blob Storage refuses about once a minute, until it is readable', async () => {
        vi.useFakeTimers();
        const doc = new Y.Doc();
        const corrupted: string[] = [];
        const stop = attach(doc, corrupted);
        const [big] = typed(['big']);
        deliver([pointer('big', big)]);
        for (let second = 0; second < 3600; second++) {
            await vi.advanceTimersByTimeAsync(1_000);
            rec.open[0]?.fail('storage/unauthorized');
        }
        expect(rec.started.length).toBeGreaterThan(50);
        expect(rec.started.length).toBeLessThan(80);

        // The rules are fixed: the update still lands, without a new delivery
        await vi.advanceTimersByTimeAsync(61_000);
        rec.open[0].succeed(big);
        await flush();
        expect(doc.getText('t').toString()).toBe('big');
        expect(corrupted).toEqual([]);
        stop();
    });
});
