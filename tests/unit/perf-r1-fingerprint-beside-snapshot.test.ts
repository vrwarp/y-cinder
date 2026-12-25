/**
 * Initial sync downloaded an offloaded delete-set fingerprint first and the
 * snapshot (or the fold tail) after it, although neither depends on the
 * other: a cold start waited for one more Storage transfer than it had to.
 *
 * The SDK is faked at its boundary; downloads settle when the test says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { performInitialSync, SyncContext } from '../../src/sync';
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

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/firestore')>()),
    collection: () => ({}),
    doc: () => ({}),
    query: () => ({}),
    orderBy: () => ({}),
    limit: () => ({}),
    serverTimestamp: () => ({}),
    getDocs: async () => ({ metadata: { fromCache: false }, docs: [], size: 0, empty: true }),
    getDoc: async () => ({ metadata: { fromCache: false }, exists: () => true, data: () => ({ ...server.main }) }),
    addDoc: async () => {
        server.pushes++;
        return { id: 'pushed' };
    },
}));

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    ref: (_storage: unknown, path: string) => ({ path }),
    getBytes: ({ path }: { path: string }) => new Promise<ArrayBuffer>((resolve, reject) => {
        server.downloads.push({ path, resolve: blob => resolve(blob.slice().buffer as ArrayBuffer), reject });
    }),
}));

const transient = () => Object.assign(new Error('retry limit exceeded'), { code: 'storage/retry-limit-exceeded' });

/** Lets everything that is not waiting for a download run. */
const settled = () => new Promise<void>(resolve => setTimeout(resolve, 0));

describe('initial sync: fingerprint and snapshot downloads', () => {
    let writer: Y.Doc;
    let reader: Y.Doc;
    let fingerprint: Uint8Array;

    const startSync = () => performInitialSync({
        db: {}, storage: {}, path: 'docs/fingerprint-beside-snapshot', doc: reader, uid: 'reader',
        maxUpdatesThreshold: 50, isDestroyed: () => false,
    } as unknown as SyncContext);
    const requested = () => server.downloads.map(({ path }) => path);

    beforeEach(() => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        server.downloads = [];
        server.pushes = 0;
        writer = new Y.Doc();
        reader = new Y.Doc();
        const updates: Uint8Array[] = [];
        writer.on('update', (u: Uint8Array) => { updates.push(u); });
        writer.getText('t').insert(0, 'hello world');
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
        writer.destroy();
        reader.destroy();
        vi.restoreAllMocks();
    });

    it('downloads both at once, and needs both before it completes', async () => {
        let done = false;
        const sync = startSync().finally(() => { done = true; });
        await settled();
        expect(requested()).toEqual(['fingerprint', 'snapshot']);

        server.downloads[1].resolve(Y.encodeStateAsUpdate(writer));
        await settled();
        expect(done).toBe(false);
        expect(reader.getText('t').toString()).toBe('');

        server.downloads[0].resolve(fingerprint);
        const result = await sync;
        expect(result).toMatchObject({ success: true, snapshotVersion: 4, localUpdatesPushed: false });
        expect(reader.getText('t').toString()).toBe('world');
        expect(server.downloads).toHaveLength(2);
        expect(server.pushes).toBe(0);
    });

    it('a snapshot failure fails the sync, whatever becomes of the fingerprint', async () => {
        const sync = startSync();
        await settled();
        const lost = transient();
        server.downloads[1].reject(lost);
        const result = await sync;
        expect(result).toMatchObject({ success: false, error: lost, snapshotVersion: null });

        // An unhandled rejection would fail the run
        server.downloads[0].reject(transient());
        await settled();
        expect(reader.getText('t').toString()).toBe('');
    });
});
