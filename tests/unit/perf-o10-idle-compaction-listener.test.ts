/**
 * A cycle that compacts nothing leaves the history listener attached.
 *
 * Every online client triggers a compaction at the same threshold
 * crossing, and each one used to detach its history listener before
 * trying for the lock. All but the winner then attached it again having
 * compacted nothing: one more billed query (Firestore bills at least one
 * read per query) and a re-listen, per client and crossing. The real
 * `compact()` runs here against a fake Firestore; the pause now waits
 * until the cycle holds the lock and has found something to compact.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    /** The lock document, when some client holds it */
    lock: null as null | { owner: string; createdAt: number },
    updates: [] as any[],
    historyAttaches: 0,
    historyDetaches: 0,
}));

vi.mock('@firebase/firestore', () => {
    const refPath = (parts: any[]) =>
        parts.map(p => (typeof p === 'string' ? p : p?.path)).filter(Boolean).join('/');
    const missing = { exists: () => false, data: () => undefined };
    return {
        getFirestore: vi.fn(() => ({})),
        collection: vi.fn((_db: unknown, ...parts: any[]) => ({ path: refPath(parts) })),
        doc: vi.fn((_db: unknown, ...parts: any[]) => ({ path: refPath(parts) })),
        query: vi.fn((ref: any) => ref),
        orderBy: vi.fn(() => ({})),
        startAfter: vi.fn(() => ({})),
        limit: vi.fn(() => ({})),
        serverTimestamp: vi.fn(() => ({})),
        deleteField: vi.fn(() => ({})),
        addDoc: vi.fn(async () => ({ id: 'added' })),
        getDocs: vi.fn(async (q: any) => {
            const docs = q.path.endsWith('/updates') ? fake.updates : [];
            return { docs, size: docs.length, empty: docs.length === 0 };
        }),
        getDoc: vi.fn(async () => missing),
        getCountFromServer: vi.fn(async () => ({ data: () => ({ count: 0 }) })),
        runTransaction: vi.fn(async (_db: unknown, body: any) => body({
            get: async (ref: any) => fake.lock && ref.path.includes('lock')
                ? { exists: () => true, data: () => ({ owner: fake.lock!.owner, createdAt: { toMillis: () => fake.lock!.createdAt } }) }
                : missing,
            set: (ref: any, data: any) => { if (data.owner) fake.lock = { owner: data.owner, createdAt: Date.now() }; },
            delete: () => undefined,
        })),
        Bytes: { fromUint8Array: (bytes: Uint8Array) => ({ toUint8Array: () => bytes }) },
        onSnapshot: vi.fn((target: any) => {
            if (!target.path.endsWith('/history')) return () => undefined;
            fake.historyAttaches++;
            return () => { fake.historyDetaches++; };
        }),
    };
});

vi.mock('@firebase/storage', () => ({
    getStorage: vi.fn(() => ({})),
    ref: vi.fn((_s: unknown, path: string) => ({ path })),
    uploadBytes: vi.fn(async () => undefined),
    deleteObject: vi.fn(async () => undefined),
}));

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
            lastHistoryDoc: null,
            snapshotVersion: null,
            epoch: 0,
        })),
    };
});

import { FireProvider } from '../../src/provider';
import { FIRESTORE_PATHS } from '../../src/types';

describe('history listener during a cycle with nothing to compact', () => {
    let provider: FireProvider;
    let ydoc: Y.Doc;

    beforeEach(async () => {
        fake.lock = null;
        fake.updates = [];
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        ydoc = new Y.Doc();
        provider = new FireProvider({
            firebaseApp: {} as any,
            ydoc,
            path: 'docs/idle',
            cachedClockOffset: 0,
        } as any);
        await vi.waitFor(() => expect(provider.synced).toBe(true));
        fake.historyAttaches = 0;
        fake.historyDetaches = 0;
    });

    afterEach(async () => {
        await provider.destroy();
        ydoc.destroy();
        vi.restoreAllMocks();
    });

    it('stays attached when another client holds the lock', async () => {
        fake.lock = { owner: 'another-client', createdAt: Date.now() };
        await provider.compact();
        expect(fake.lock.owner).toBe('another-client');
        expect(fake).toMatchObject({ historyAttaches: 0, historyDetaches: 0 });
    });

    it('stays attached when the lock winner left nothing behind', async () => {
        await provider.compact();
        expect(fake).toMatchObject({ historyAttaches: 0, historyDetaches: 0 });
    });

    it('is paused once and resumed when there is work', async () => {
        const writer = new Y.Doc();
        writer.getMap('data').set('k', 1);
        const update = Y.encodeStateAsUpdate(writer);
        writer.destroy();
        fake.updates = [{
            id: 'u1',
            ref: { path: `docs/idle/${FIRESTORE_PATHS.UPDATES}/u1` },
            metadata: { hasPendingWrites: false },
            data: () => ({ update: { toUint8Array: () => update } }),
        }];
        await provider.compact();
        expect(fake).toMatchObject({ historyAttaches: 1, historyDetaches: 1 });
    });
});
