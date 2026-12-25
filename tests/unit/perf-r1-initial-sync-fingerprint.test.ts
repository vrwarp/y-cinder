/**
 * Initial sync and a delete-set fingerprint offloaded to Storage.
 *
 * A client whose clocks cover the snapshot skips it, so the fingerprint is
 * its only source of the deletions a fold consumed. When its download
 * failed, initial sync still reported the version as processed and the
 * snapshot listener skipped it on attach: the deletions stayed missing
 * until the next fold.
 *
 * The SDK is faked at its boundary; downloads settle when the test says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { createSnapshotListener, performInitialSync, SyncContext } from '../../src/sync';
import { mergeUpdatesWithMeta } from '../../src/merge-core';

interface Download {
    path: string;
    resolve: (blob: Uint8Array) => void;
    reject: (err: unknown) => void;
}

const server = vi.hoisted(() => ({
    main: {} as Record<string, any>,
    /** Every download asked for, in order. */
    downloads: [] as Download[],
    pushes: 0,
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    const mainSnapshot = () => ({ metadata: { fromCache: false }, exists: () => true, data: () => ({ ...server.main }) });
    return {
        ...actual,
        collection: () => ({}),
        doc: () => ({}),
        query: () => ({}),
        orderBy: () => ({}),
        limit: () => ({}),
        serverTimestamp: () => ({}),
        getDocs: async () => ({ metadata: { fromCache: false }, docs: [], size: 0, empty: true }),
        getDoc: async () => mainSnapshot(),
        addDoc: async () => {
            server.pushes++;
            return { id: 'pushed' };
        },
        onSnapshot: (_target: unknown, next: (snapshot: any) => unknown) => {
            void next(mainSnapshot()); // the delivery on attach
            return () => undefined;
        },
    };
});

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    ref: (_storage: unknown, path: string) => ({ path }),
    getBytes: ({ path }: { path: string }) => new Promise<ArrayBuffer>((resolve, reject) => {
        server.downloads.push({ path, resolve: blob => resolve(blob.slice().buffer as ArrayBuffer), reject });
    }),
}));

const transient = () => Object.assign(new Error('retry limit exceeded'), { code: 'storage/retry-limit-exceeded' });

describe('initial sync: offloaded delete-set fingerprint', () => {
    let writer: Y.Doc;
    let reader: Y.Doc;
    let fingerprint: Uint8Array;
    let unsubscribe: () => void;

    const syncContext = () => ({
        db: {}, storage: {}, path: 'docs/initial-fingerprint', doc: reader, uid: 'reader',
        maxUpdatesThreshold: 50, isDestroyed: () => false, getEpoch: () => 0,
    } as unknown as SyncContext);

    /** Lets everything that is not waiting for a download run. */
    const settled = () => vi.advanceTimersByTimeAsync(0);
    const requested = () => server.downloads.map(({ path }) => path);

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
        server.downloads = [];
        server.pushes = 0;
        unsubscribe = () => undefined;

        writer = new Y.Doc();
        const updates: Uint8Array[] = [];
        writer.on('update', (u: Uint8Array) => { updates.push(u); });
        writer.getText('t').insert(0, 'hello world');
        reader = new Y.Doc();
        Y.applyUpdate(reader, updates[0]);
        // The fold consumed a deletion the reader never received
        writer.getText('t').delete(0, 6);
        const fold = mergeUpdatesWithMeta(updates, { gc: true });
        fingerprint = fold.dsUpdate!;
        server.main = {
            version: 4,
            stateVector: toBase64(fold.stateVector),
            stateVectorContiguous: true,
            snapshotStoragePath: 'snapshot',
            deleteSetStoragePath: 'fingerprint',
        };
    });

    afterEach(() => {
        unsubscribe();
        writer.destroy();
        reader.destroy();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('leaves a version whose fingerprint failed to download to the snapshot listener', async () => {
        const sync = performInitialSync(syncContext());
        await settled();
        expect(requested()).toEqual(['fingerprint']);
        server.downloads[0].reject(transient());
        const result = await sync;
        expect(result.success).toBe(true);
        expect(reader.getText('t').toString()).toBe('hello world');

        unsubscribe = createSnapshotListener(syncContext(), result.snapshotVersion);
        await settled();
        expect(requested()).toEqual(['fingerprint', 'fingerprint']);
        server.downloads[1].resolve(fingerprint);
        await settled();
        expect(reader.getText('t').toString()).toBe('world');
    });

    it('reports a version it processed, which the snapshot listener then skips', async () => {
        const sync = performInitialSync(syncContext());
        await settled();
        server.downloads[0].resolve(fingerprint);
        const result = await sync;
        expect(result).toMatchObject({ success: true, snapshotVersion: 4, localUpdatesPushed: false });
        expect(reader.getText('t').toString()).toBe('world');

        unsubscribe = createSnapshotListener(syncContext(), result.snapshotVersion);
        await settled();
        expect(requested()).toEqual(['fingerprint']);
        expect(server.pushes).toBe(0);
    });
});
