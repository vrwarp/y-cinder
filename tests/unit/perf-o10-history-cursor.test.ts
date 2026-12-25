/**
 * The paused history listener resumes where it stopped.
 *
 * Every compaction cycle (including one that loses the lock) detaches the
 * history listener and attaches a new one. That one started after the last
 * segment INITIAL SYNC read, so each cycle re-read and re-billed every
 * segment written since: the k-th cycle after launch cost k segment reads
 * on top of the one it had just written. It now starts after the last
 * segment the listener delivered.
 *
 * Firestore is faked at the SDK boundary: the history collection is a
 * plain array and an attached query is answered with the documents after
 * its cursor, which are counted as reads.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    /** The server's history collection, in startTime order */
    segments: [] as any[],
    /** Segment ids delivered per history attach */
    reads: [] as string[][],
    /** Live history listeners */
    live: new Set<(snapshot: any) => void>(),
    fromCache: false,
}));

const deliver = (next: (snapshot: any) => void, docs: any[]) => next({
    size: docs.length,
    docs,
    metadata: { fromCache: fake.fromCache },
    docChanges: () => docs.map(doc => ({ type: 'added', doc })),
});

vi.mock('@firebase/firestore', () => {
    const refPath = (parts: any[]) =>
        parts.map(p => (typeof p === 'string' ? p : p?.path)).filter(Boolean).join('/');
    return {
        getFirestore: vi.fn(() => ({})),
        collection: vi.fn((_db: unknown, ...parts: any[]) => ({ path: refPath(parts) })),
        doc: vi.fn((_db: unknown, ...parts: any[]) => ({ path: refPath(parts) })),
        query: vi.fn((ref: any, ...constraints: any[]) => Object.assign({}, ref, ...constraints)),
        orderBy: vi.fn(() => ({})),
        documentId: vi.fn(() => '__name__'),
        startAfter: vi.fn((startTime: number, id: string) => ({ cursor: { startTime, id } })),
        serverTimestamp: vi.fn(() => ({})),
        addDoc: vi.fn(async () => ({ id: 'added' })),
        Bytes: { fromUint8Array: (bytes: Uint8Array) => ({ toUint8Array: () => bytes }) },
        onSnapshot: vi.fn((target: any, next: (s: any) => void) => {
            if (!target.path.endsWith('/history')) return () => undefined;
            const from = target.cursor ? fake.segments.findIndex(d =>
                d.id === target.cursor.id && d.get('startTime') === target.cursor.startTime) + 1 : 0;
            const docs = fake.segments.slice(from);
            fake.reads.push(docs.map(d => d.id));
            fake.live.add(next);
            deliver(next, docs);
            return () => { fake.live.delete(next); };
        }),
    };
});

vi.mock('@firebase/storage', () => ({ getStorage: vi.fn(() => ({})) }));

vi.mock('../../src/sync', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/sync')>();
    return {
        ...actual,
        performInitialSync: vi.fn(async () => ({
            success: true,
            updatesApplied: 0,
            localUpdatesPushed: false,
            lastSyncedDoc: null,
            syncedUpdateCount: 0,
            lastHistoryDoc: fake.segments[fake.segments.length - 1] ?? null,
            snapshotVersion: null,
            epoch: 0,
        })),
    };
});

vi.mock('../../src/compaction', () => ({ compact: vi.fn() }));

import { FireProvider } from '../../src/provider';
import { compact as tieredCompaction } from '../../src/compaction';

let clock = 0;

/** A history segment holding one edit by a client of its own. */
const segment = (key: string, hasPendingWrites = false) => {
    const writer = new Y.Doc();
    writer.getMap('data').set(key, true);
    const bytes = Y.encodeStateAsUpdate(writer);
    writer.destroy();
    const data: any = { segment: { toUint8Array: () => bytes }, startTime: ++clock };
    return {
        id: key,
        metadata: { hasPendingWrites },
        data: () => data,
        get: (field: string) => data[field],
    };
};

describe('history listener cursor across compactions', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;

    /** Runs one cycle that writes `docs` while the listener is paused. */
    const cycle = async (...docs: any[]) => {
        vi.mocked(tieredCompaction).mockImplementationOnce(async (ctx) => {
            ctx.onWorkFound?.();
            expect(fake.live.size, 'listener paused').toBe(0);
            fake.segments.push(...docs);
            return { success: true, type: 'history', updatesCompacted: docs.length, historySegmentsMerged: 0 };
        });
        await provider.compact();
        expect(fake.live.size, 'listener resumed').toBe(1);
    };

    const start = async () => {
        ydoc = new Y.Doc();
        provider = new FireProvider({
            firebaseApp: {} as any,
            ydoc,
            path: 'docs/cursor',
            cachedClockOffset: 0,
        } as any);
        await vi.waitFor(() => expect(provider.synced).toBe(true));
        fake.reads.length = 0;
    };

    beforeEach(() => {
        fake.segments.length = 0;
        fake.reads.length = 0;
        fake.live.clear();
        fake.fromCache = false;
    });

    afterEach(async () => {
        await provider.destroy();
        ydoc.destroy();
    });

    it('reads each segment once, however many cycles run', async () => {
        fake.segments.push(segment('before-launch'));
        await start();

        await cycle(segment('a1'));
        await cycle(segment('a2'));
        await cycle(); // nothing new for this client
        // Written by another client while the listener is live
        const live = segment('a3');
        fake.segments.push(live);
        fake.live.forEach(next => deliver(next, [live]));
        await cycle(segment('a4'));

        expect(fake.reads).toEqual([['a1'], ['a2'], [], ['a4']]);
        expect(Object.keys(ydoc.getMap('data').toJSON()).sort()).toEqual(['a1', 'a2', 'a3', 'a4']);
    });

    it('keeps only the position of the newest segment, not its payload', async () => {
        const last = segment('before-launch');
        fake.segments.push(last);
        await start();
        expect((provider as any)._historyCursor).toEqual({ startTime: last.get('startTime'), id: 'before-launch' });

        const newer = segment('a1');
        await cycle(newer);
        expect((provider as any)._historyCursor).toEqual({ startTime: newer.get('startTime'), id: 'a1' });
    });

    it('starts after the newest segment when initial sync found none', async () => {
        await start();
        await cycle(segment('b1'));
        await cycle(segment('b2'));
        expect(fake.reads).toEqual([['b1'], ['b2']]);
    });

    it('does not skip segments a cache-served delivery may lack', async () => {
        await start();
        fake.fromCache = true;
        await cycle(segment('c1'), segment('c2'));
        fake.fromCache = false;
        await cycle(segment('c3'));
        expect(fake.reads).toEqual([['c1', 'c2'], ['c1', 'c2', 'c3']]);
    });

    it('never uses an uncommitted segment as the cursor', async () => {
        await start();
        await cycle(segment('d1'), segment('d2', true));
        await cycle();
        expect(fake.reads).toEqual([['d1', 'd2'], ['d2']]);
    });
});
