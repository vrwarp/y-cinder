/**
 * Compaction keeps no payload for the offloaded updates its own session wrote.
 *
 * A reclaimed update blob normally keeps its merged payload in memory until
 * the next cycle (or destroy()), and costs a pointer read after the delete,
 * because a writer whose ack was lost can re-send the pointer meanwhile.
 * Compaction only takes documents without pending writes, so a pointer this
 * session wrote has been acknowledged here and is never re-sent: after a
 * large import the importing client held the whole update (1 MB or more)
 * for nothing, often for the rest of the session.
 *
 * Firestore, Storage and the lock are a small in-memory fake.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';

const server = vi.hoisted(() => {
    /** Firestore documents by full path, in insertion order. */
    const docs = new Map<string, Record<string, any>>();
    const blobs = new Map<string, Uint8Array>();
    /** Paths getDocFromServer read. */
    const serverReads: string[] = [];
    /** What deleteObject fails with, if anything. */
    const deleteFailure = { code: null as string | null };
    const join = (parts: string[]) => parts.filter(Boolean).join('/');
    const refOf = (path: string) => ({ path, id: path.split('/').pop() as string });
    const snapshotOf = (path: string) => {
        const data = docs.get(path);
        return {
            id: refOf(path).id,
            ref: refOf(path),
            metadata: { hasPendingWrites: false },
            exists: () => data !== undefined,
            data: () => data && { ...data },
        };
    };
    return { docs, blobs, serverReads, deleteFailure, join, refOf, snapshotOf };
});

vi.mock('@firebase/firestore', () => {
    const at = (base: any, ...segments: string[]) => server.refOf(server.join([base?.path ?? '', ...segments]));
    const getDocs = async (q: { path: string }) => {
        const docs = [...server.docs.keys()]
            .filter(p => p.startsWith(`${q.path}/`) && !p.slice(q.path.length + 1).includes('/'))
            .map(server.snapshotOf);
        return { docs, empty: docs.length === 0, size: docs.length };
    };
    return {
        Bytes: { fromUint8Array: (u: Uint8Array) => ({ toUint8Array: () => u.slice() }) },
        Timestamp: { now: () => ({ toMillis: () => 0 }) },
        doc: (base: any, ...segments: string[]) => segments.length === 0
            ? server.refOf(`${base.path}/auto${server.docs.size}`)
            : at(base, ...segments),
        collection: at,
        query: (coll: { path: string }) => ({ path: coll.path }),
        orderBy: () => ({}),
        limit: () => ({}),
        where: () => ({}),
        serverTimestamp: () => ({ toMillis: () => Date.now() }),
        deleteField: () => undefined,
        getDoc: async (ref: { path: string }) => server.snapshotOf(ref.path),
        getDocFromServer: async (ref: { path: string }) => {
            server.serverReads.push(ref.path);
            return server.snapshotOf(ref.path);
        },
        getDocs,
        getCountFromServer: async (q: { path: string }) => {
            const { size } = await getDocs(q);
            return { data: () => ({ count: size }) };
        },
        runTransaction: async (_db: unknown, body: (tx: any) => Promise<any>) => {
            const writes: Array<() => void> = [];
            const result = await body({
                get: async (ref: { path: string }) => server.snapshotOf(ref.path),
                set: (ref: { path: string }, data: any) => {
                    writes.push(() => server.docs.set(ref.path, { ...server.docs.get(ref.path), ...data }));
                },
                update: (ref: { path: string }, data: any) => {
                    writes.push(() => server.docs.set(ref.path, { ...server.docs.get(ref.path), ...data }));
                },
                delete: (ref: { path: string }) => { writes.push(() => server.docs.delete(ref.path)); },
            });
            writes.forEach(write => write());
            return result;
        },
    };
});

vi.mock('@firebase/storage', () => ({
    ref: (_storage: unknown, path: string) => ({ fullPath: path }),
    uploadBytes: async (r: { fullPath: string }, bytes: Uint8Array) => { server.blobs.set(r.fullPath, bytes); },
    getBytes: async (r: { fullPath: string }) => {
        const blob = server.blobs.get(r.fullPath);
        if (!blob) throw Object.assign(new Error(r.fullPath), { code: 'storage/object-not-found' });
        return blob.slice().buffer;
    },
    deleteObject: async (r: { fullPath: string }) => {
        const { code } = server.deleteFailure;
        if (code !== null) throw Object.assign(new Error(code), { code });
        server.blobs.delete(r.fullPath);
    },
}));

vi.mock('../../src/locking', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../src/locking')>(),
    acquireLock: async () => true,
    releaseLock: async () => undefined,
}));

import { compact } from '../../src/compaction';
import { UpdateBlobReclaim } from '../../src/storage-blobs';
import { FIRESTORE_PATHS } from '../../src/types';

const PATH = 'docs/own-update-blobs';
const UID = 'uid-compactor';

/** An offloaded update: its blob in Storage behind a pointer document. */
function seedOffloadedUpdate(id: string, createdBy: string, clientID: number): Uint8Array {
    const source = new Y.Doc();
    source.clientID = clientID;
    source.getMap('m').set(id, `content of ${id}`);
    const update = Y.encodeStateAsUpdate(source);
    source.destroy();

    const updateStoragePath = `${PATH}/large_updates/${id}.bin`;
    server.blobs.set(updateStoragePath, update);
    server.docs.set(`${PATH}/${FIRESTORE_PATHS.UPDATES}/${id}`, {
        updateStoragePath,
        createdBy,
        createdAt: { toMillis: () => 1 },
        clientIDs: [clientID],
        clientClocks: [1],
    });
    return update;
}

async function runCycle(deferredUpdateBlobs: UpdateBlobReclaim[]) {
    server.docs.set(`${PATH}/${FIRESTORE_PATHS.LOCK_COMPACTION}`, { owner: UID, createdAt: { toMillis: () => Date.now() } });
    const result = await compact({
        db: {} as any,
        storage: {} as any,
        path: PATH,
        uid: UID,
        lockTTL: 60_000,
        compactionLimit: 100,
        cachedClockOffset: 0,
        isDestroyed: () => false,
        deferredUpdateBlobs,
    });
    expect(result.error).toBeUndefined();
    return result;
}

describe('reclaiming the blobs of offloaded updates', () => {
    beforeEach(() => {
        server.docs.clear();
        server.blobs.clear();
        server.serverReads.length = 0;
        server.deleteFailure.code = null;
        for (const level of ['log', 'debug', 'warn'] as const) {
            vi.spyOn(console, level).mockImplementation(() => undefined);
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("holds a payload only for other sessions' updates, and re-reads only their pointers", async () => {
        seedOffloadedUpdate('own', UID, 1);
        const foreign = seedOffloadedUpdate('foreign', 'uid-peer', 2);

        const deferred: UpdateBlobReclaim[] = [];
        const result = await runCycle(deferred);
        expect(result.updatesCompacted).toBe(2);

        const byPath = new Map(deferred.map(blob => [blob.path, blob]));
        expect([...byPath.keys()].sort()).toEqual([
            `${PATH}/large_updates/foreign.bin`,
            `${PATH}/large_updates/own.bin`,
        ]);
        expect(byPath.get(`${PATH}/large_updates/own.bin`)).toEqual({ path: `${PATH}/large_updates/own.bin` });
        // Unchanged for a peer's: its writer may still re-send the pointer
        expect(byPath.get(`${PATH}/large_updates/foreign.bin`)!.payload).toEqual(foreign);
        expect(byPath.get(`${PATH}/large_updates/foreign.bin`)!.pointer).toBeDefined();

        // The next cycle deletes both blobs, with one pointer read
        await runCycle(deferred);
        expect([...server.blobs.keys()].filter(p => p.includes('/large_updates/'))).toEqual([]);
        expect(server.serverReads).toEqual([`${PATH}/${FIRESTORE_PATHS.UPDATES}/foreign`]);
    });

    /**
     * A cycle that runs while Storage is unreachable (the client just went
     * offline) used to forget the blobs it was due to delete: nothing else
     * ever names them, so each stayed in billed Storage for good.
     */
    it('keeps the blobs an unreachable Storage could not delete for the next cycle', async () => {
        seedOffloadedUpdate('a', UID, 1);
        const foreign = seedOffloadedUpdate('b', 'uid-peer', 2);
        const deferred: UpdateBlobReclaim[] = [];
        await runCycle(deferred);

        server.deleteFailure.code = 'storage/retry-limit-exceeded';
        await runCycle(deferred);
        expect(deferred.map(blob => blob.path).sort()).toEqual([
            `${PATH}/large_updates/a.bin`,
            `${PATH}/large_updates/b.bin`,
        ]);
        // Still able to give the blob back to a re-sent pointer
        expect(deferred.find(blob => blob.path.endsWith('/b.bin'))!.payload).toEqual(foreign);

        server.deleteFailure.code = null;
        await runCycle(deferred);
        expect(deferred).toEqual([]);
        expect([...server.blobs.keys()].filter(p => p.includes('/large_updates/'))).toEqual([]);
    });

    it.each(['storage/object-not-found', 'storage/unauthorized'])('does not retry a delete that failed with %s', async (code) => {
        seedOffloadedUpdate('a', UID, 1);
        const deferred: UpdateBlobReclaim[] = [];
        await runCycle(deferred);

        server.deleteFailure.code = code;
        await runCycle(deferred);
        expect(deferred).toEqual([]);
    });
});
