/**
 * What initial sync downloaded must be collectable while its push waits for
 * the server.
 *
 * addDoc settles only on the server's acknowledgement, which a connection
 * dropped mid-push withholds until it returns. Initial sync kept every
 * fetched blob, the O(document) snapshot among them, in memory for as long.
 *
 * The SDK is faked at its boundary; the push stays pending until the test
 * settles it. The fakes are plain functions: vi.fn() would record and
 * retain what it is given.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { performInitialSync, SyncContext } from '../../src/sync';
import { DEFAULTS } from '../../src/types';
import { aggregateClockEnds, extractClockEnds } from '../../src/update-metadata';

const server = vi.hoisted(() => ({
    main: {} as Record<string, any>,
    updates: [] as Record<string, any>[],
    /** Cloud Storage objects by path. */
    blobs: new Map<string, Uint8Array>(),
    /** The downloads handed to initial sync, weakly held. */
    downloads: [] as WeakRef<ArrayBuffer>[],
    /** Pushes the server has not answered. */
    pushes: [] as { data: any; ack: () => void; reject: (err: Error) => void }[],
    /** Paths uploaded and deleted. */
    uploads: [] as string[],
    deletes: [] as string[],
}));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/firestore')>()),
    collection: (_db: unknown, _path: string, name: string) => ({ name }),
    doc: () => ({}),
    query: (source: any) => source,
    orderBy: () => ({}),
    limit: () => ({}),
    serverTimestamp: () => ({}),
    getDocs: async ({ name }: { name: string }) => {
        const docs = (name === 'updates' ? server.updates : []).map(row => ({
            metadata: { hasPendingWrites: false, fromCache: false },
            data: () => ({ ...row }),
        }));
        return { metadata: { fromCache: false }, docs, size: docs.length, empty: docs.length === 0 };
    },
    getDoc: async () => ({ metadata: { fromCache: false }, exists: () => true, data: () => ({ ...server.main }) }),
    addDoc: (_collection: unknown, data: any) => new Promise((resolve, reject) => {
        server.pushes.push({ data, ack: () => resolve({ id: 'pushed' }), reject });
    }),
}));

vi.mock('@firebase/storage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@firebase/storage')>()),
    ref: (_storage: unknown, path: string) => ({ fullPath: path }),
    getBytes: async ({ fullPath }: { fullPath: string }) => {
        const buffer = server.blobs.get(fullPath)!.slice().buffer as ArrayBuffer;
        server.downloads.push(new WeakRef(buffer));
        return buffer;
    },
    uploadBytes: async ({ fullPath }: { fullPath: string }) => { server.uploads.push(fullPath); },
    getMetadata: async () => ({}),
    deleteObject: async ({ fullPath }: { fullPath: string }) => { server.deletes.push(fullPath); },
}));

setFlagsFromString('--expose_gc');
const gc: () => void = runInNewContext('gc');

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** Resolves once the push waits for the server, however busy the machine is. */
const pushStarted = () => vi.waitFor(() => expect(server.pushes).toHaveLength(1), { timeout: 25_000 });

/** How many of the downloads are still in memory after a few collections. */
async function downloadsAlive(): Promise<number> {
    let alive = server.downloads.length;
    for (let i = 0; i < 10 && alive > 0; i++) {
        await tick(); // a WeakRef target survives the job that created or read it
        gc();
        alive = server.downloads.filter(ref => ref.deref() !== undefined).length;
    }
    return alive;
}

describe('initial sync waiting for its push', { timeout: 30_000 }, () => {
    let doc: Y.Doc;

    const syncContext = (): SyncContext => ({
        db: {} as any,
        path: 'docs/push-releases-blobs',
        doc,
        uid: 'writer',
        maxUpdatesThreshold: 50,
        isDestroyed: () => false,
        storage: {} as any,
    });

    beforeEach(() => {
        server.updates = [];
        server.blobs.clear();
        server.downloads = [];
        server.pushes = [];
        server.uploads = [];
        server.deletes = [];

        // A snapshot and a storage-backed update on top of it
        const source = new Y.Doc();
        source.getText('t').insert(0, 'snapshot ');
        server.blobs.set('snapshot', Y.encodeStateAsUpdate(source));
        server.main = {
            version: 7,
            snapshotStoragePath: 'snapshot',
            stateVector: toBase64(Y.encodeStateVector(source)),
            stateVectorContiguous: true,
        };
        const before = Y.encodeStateVector(source);
        source.getText('t').insert(9, 'update ');
        const update = Y.encodeStateAsUpdate(source, before);
        server.blobs.set('update', update);
        server.updates.push({ updateStoragePath: 'update', ...aggregateClockEnds(extractClockEnds(update)) });
        source.destroy();

        doc = new Y.Doc();
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        doc.destroy();
        vi.restoreAllMocks();
    });

    it('holds none of the downloaded blobs, and completes once acknowledged', async () => {
        doc.getText('local').insert(0, 'offline edit');
        const sync = performInitialSync(syncContext());
        await pushStarted();
        expect(server.downloads).toHaveLength(2);

        expect(await downloadsAlive()).toBe(0);

        server.pushes[0].ack();
        const result = await sync;
        expect(result).toMatchObject({ success: true, updatesApplied: 2, localUpdatesPushed: true, snapshotVersion: 7, epoch: 0 });
        expect(result).not.toHaveProperty('localDiff');
        expect(doc.getText('t').toString()).toBe('snapshot update ');

        // The push carries the local edit and nothing else
        const pushed = new Y.Doc();
        Y.applyUpdate(pushed, server.pushes[0].data.update.toUint8Array());
        expect(pushed.getText('local').toString()).toBe('offline edit');
        expect(pushed.getText('t').toString()).toBe('');
        pushed.destroy();
    });

    it('computes the push before anything else can edit the doc', async () => {
        doc.getText('local').insert(0, 'before');
        let captured: Uint8Array | undefined;
        const sync = performInitialSync({
            ...syncContext(),
            onLocalStateCaptured: () => {
                captured = Y.encodeStateVector(doc);
                queueMicrotask(() => doc.getText('local').insert(6, ' after'));
            },
        });
        await pushStarted();
        server.pushes[0].ack();
        await sync;

        expect(doc.getText('local').toString()).toBe('before after');
        const { clientIDs, clientClocks } = server.pushes[0].data;
        expect(clientIDs).toEqual([doc.clientID]);
        expect(clientClocks).toEqual([Y.decodeStateVector(captured!).get(doc.clientID)]);
    });

    it('fails when the push is rejected, deleting the blob uploaded for it', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const text = Array.from({ length: DEFAULTS.INLINE_UPDATE_LIMIT / 8 + 1 }, (_, i) => String(i).padStart(8, '0')).join('');
        doc.getText('local').insert(0, text);
        const sync = performInitialSync(syncContext());
        await pushStarted();
        expect(server.uploads).toEqual([server.pushes[0].data.updateStoragePath]);
        expect(server.deletes).toEqual([]);

        const denied = Object.assign(new Error('denied'), { code: 'permission-denied' });
        server.pushes[0].reject(denied);
        const result = await sync;

        expect(result).toMatchObject({ success: false, error: denied, localUpdatesPushed: false, lastSyncedDoc: null, snapshotVersion: null });
        expect(server.deletes).toEqual(server.uploads);
    });
});
