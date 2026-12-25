/**
 * The Cloud Storage traffic of one compaction cycle: which blobs a fold
 * leaves behind when it fails, what it uploads, downloads and deletes at the
 * same time, and which payloads it keeps in memory meanwhile.
 *
 * compact() runs for real against an in-memory Firestore and Storage, so
 * the order of the calls is observable without an emulator.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';

const fake = vi.hoisted(() => ({
    docs: new Map<string, Record<string, any>>(),
    blobs: new Map<string, Uint8Array>(),
    /** Every Storage call and transaction, in order: "upload:<path>", ... */
    log: [] as string[],
    DELETE: { sentinel: 'deleteField' },
    nextId: 0,
    /** Awaited inside the Storage call named, before it takes effect. */
    onStorage: null as null | ((op: string, path: string) => unknown),
    /** Called in place of applying a transaction's writes. */
    onCommit: null as null | ((apply: () => void, writes: string[]) => unknown),
    onQuery: null as null | ((path: string) => unknown),
    /** The buffers getBytes returned, by blob path. */
    downloaded: new Map<string, WeakRef<ArrayBuffer>>(),
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    const snapOf = (path: string) => {
        const data = fake.docs.get(path);
        return {
            id: path.split('/').pop(),
            ref: { path, id: path.split('/').pop() },
            metadata: { hasPendingWrites: false },
            exists: () => data !== undefined,
            data: () => data && { ...data },
        };
    };
    const matching = (q: { path: string; limit?: number }) => [...fake.docs.keys()]
        .filter(p => p.startsWith(`${q.path}/`) && !p.slice(q.path.length + 1).includes('/'))
        .slice(0, q.limit ?? Infinity);
    const write = (path: string, data: Record<string, any>, merge: boolean) => {
        const next = { ...(merge ? fake.docs.get(path) : {}), ...data };
        for (const key of Object.keys(next)) if (next[key] === fake.DELETE) delete next[key];
        fake.docs.set(path, next);
    };
    return {
        ...actual,
        collection: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
        doc: (parent: any, ...segments: string[]) => {
            const path = segments.length > 0 ? segments.join('/') : `${parent.path}/auto-${fake.nextId++}`;
            return { path, id: path.split('/').pop() };
        },
        orderBy: () => ({}),
        limit: (n: number) => ({ limit: n }),
        query: (coll: { path: string }, ...constraints: any[]) => Object.assign({ path: coll.path }, ...constraints),
        serverTimestamp: () => ({ toMillis: () => Date.now() }),
        deleteField: () => fake.DELETE,
        getDoc: async (ref: { path: string }) => snapOf(ref.path),
        getDocFromServer: async (ref: { path: string }) => snapOf(ref.path),
        getDocs: async (q: any) => {
            await fake.onQuery?.(q.path);
            const docs = matching(q).map(snapOf);
            return { docs, size: docs.length, empty: docs.length === 0 };
        },
        getCountFromServer: async (q: any) => ({ data: () => ({ count: matching(q).length }) }),
        runTransaction: async (_db: unknown, body: (t: any) => Promise<unknown>) => {
            const writes: (() => void)[] = [];
            const names: string[] = [];
            const queue = (name: string, op: () => void) => { names.push(name); writes.push(op); };
            const result = await body({
                get: async (ref: { path: string }) => snapOf(ref.path),
                set: (ref: any, data: any, options?: any) => queue(`set:${ref.path}`, () => write(ref.path, data, !!options?.merge)),
                update: (ref: any, data: any) => queue(`update:${ref.path}`, () => write(ref.path, data, true)),
                delete: (ref: any) => queue(`delete:${ref.path}`, () => { fake.docs.delete(ref.path); }),
            });
            const apply = () => writes.forEach(op => op());
            if (fake.onCommit) await fake.onCommit(apply, names); else apply();
            fake.log.push(`commit:${names.join(',')}`);
            return result;
        },
    };
});

vi.mock('@firebase/storage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/storage')>();
    const notFound = (path: string) => Object.assign(new Error(`no blob ${path}`), { code: 'storage/object-not-found' });
    return {
        ...actual,
        ref: (_storage: unknown, fullPath: string) => ({ fullPath }),
        uploadBytes: async ({ fullPath }: { fullPath: string }, data: Uint8Array) => {
            fake.log.push(`upload:${fullPath}`);
            await fake.onStorage?.('upload', fullPath);
            fake.blobs.set(fullPath, new Uint8Array(data));
            fake.log.push(`uploaded:${fullPath}`);
        },
        getBytes: async ({ fullPath }: { fullPath: string }) => {
            fake.log.push(`download:${fullPath}`);
            await fake.onStorage?.('download', fullPath);
            const blob = fake.blobs.get(fullPath);
            if (!blob) throw notFound(fullPath);
            fake.log.push(`downloaded:${fullPath}`);
            const buffer = blob.slice().buffer;
            fake.downloaded.set(fullPath, new WeakRef(buffer));
            return buffer;
        },
        deleteObject: async ({ fullPath }: { fullPath: string }) => {
            fake.log.push(`remove:${fullPath}`);
            await fake.onStorage?.('remove', fullPath);
            if (!fake.blobs.delete(fullPath)) throw notFound(fullPath);
            fake.log.push(`removed:${fullPath}`);
        },
    };
});

// Blobs are stored raw, so that a test can put its own into the fake Storage.
vi.mock('../../src/gzip', () => ({ gzipBlob: async () => { throw new Error('no compression in this test'); } }));

import { Bytes } from '@firebase/firestore';
import { compact, CompactionContext } from '../../src/compaction';

const PATH = 'docs/d';
const LOCK = `${PATH}/metadata/lock_compaction`;

const context = (overrides: Partial<CompactionContext> = {}): CompactionContext => ({
    db: {} as any,
    storage: {} as any,
    path: PATH,
    uid: 'me',
    lockTTL: 60_000,
    cachedClockOffset: 0,
    compactionLimit: 500,
    isDestroyed: () => false,
    historyFoldThreshold: 1, // always fold
    ...overrides,
});

const writer = () => {
    const ydoc = new Y.Doc();
    let n = 0;
    return {
        ydoc,
        /** One edit, as the update a client would send. */
        edit(key = `k${n}`): Uint8Array {
            const before = Y.encodeStateVector(ydoc);
            ydoc.getMap('m').set(key, `value-${n++}`);
            return Y.encodeStateAsUpdate(ydoc, before);
        },
    };
};

let updateCount = 0;
const addInline = (update: Uint8Array) => {
    fake.docs.set(`${PATH}/updates/u${String(updateCount++).padStart(4, '0')}`, { update: Bytes.fromUint8Array(update), createdAt: 1, epoch: 0 });
};
const addOffloaded = (update: Uint8Array): string => {
    const id = `u${String(updateCount++).padStart(4, '0')}`;
    const blobPath = `${PATH}/large_updates/${id}.bin`;
    fake.blobs.set(blobPath, update);
    fake.docs.set(`${PATH}/updates/${id}`, { updateStoragePath: blobPath, createdAt: 1, epoch: 0 });
    return blobPath;
};
const foldBlobs = () => [...fake.blobs.keys()].filter(p => !p.includes('/large_updates/'));

beforeEach(() => {
    fake.docs.clear();
    fake.blobs.clear();
    fake.log.length = 0;
    fake.downloaded.clear();
    fake.onStorage = fake.onCommit = fake.onQuery = null;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('blobs of a failed fold', () => {
    it('are deleted when the commit finds the lock gone', async () => {
        const w = writer();
        addInline(w.edit());
        fake.onStorage = (op) => {
            if (op === 'upload') fake.docs.set(LOCK, { owner: 'someone-else', createdAt: { toMillis: () => Date.now() } });
        };

        const result = await compact(context({ maxDeleteSetFieldBytes: 0 }));

        expect(result.success).toBe(false);
        expect(fake.log.filter(l => l.startsWith('uploaded:'))).toHaveLength(2); // snapshot + delete set
        expect(foldBlobs()).toEqual([]);
        expect(fake.docs.get(LOCK)?.owner).toBe('someone-else');
        expect([...fake.docs.keys()].filter(p => p.includes('/updates/'))).toHaveLength(1);
    });

    it('are kept when the commit landed but reported a failure', async () => {
        const w = writer();
        addInline(w.edit());
        fake.onCommit = (apply, writes) => {
            apply();
            if (writes.includes(`set:${PATH}`)) {
                throw Object.assign(new Error('ack lost'), { code: 'permission-denied' });
            }
        };

        const result = await compact(context());

        expect(result.success).toBe(false);
        expect(foldBlobs()).toEqual([fake.docs.get(PATH)!.snapshotStoragePath]);
    });

    it('are deleted when one of them cannot be uploaded', async () => {
        const w = writer();
        addInline(w.edit());
        fake.onStorage = (op, path) => {
            if (op === 'upload' && path.includes('/ds_v')) throw Object.assign(new Error('quota'), { code: 'storage/quota-exceeded' });
        };

        const result = await compact(context({ maxDeleteSetFieldBytes: 0 }));

        expect(result.success).toBe(false);
        expect(fake.log.some(l => l.startsWith('uploaded:'))).toBe(true);
        expect(foldBlobs()).toEqual([]);
        expect(fake.docs.has(LOCK)).toBe(false); // released
    });
});

/** Resolves once `ready()` holds, or gives up after a number of turns of the event loop. */
async function settle(ready: () => boolean): Promise<void> {
    for (let turn = 0; turn < 200 && !ready(); turn++) {
        await new Promise(resolve => setTimeout(resolve, 0));
    }
}

/** Runs a first fold, so that the next one replaces a base, a delete set and a tail. */
async function foldTwice(w: ReturnType<typeof writer>, overrides: Partial<CompactionContext> = {}) {
    for (let i = 0; i < 200; i++) w.edit();
    addInline(Y.encodeStateAsUpdate(w.ydoc));
    await compact(context({ maxDeleteSetFieldBytes: 0, ...overrides }));
    addInline(w.edit());
    await compact(context({ maxDeleteSetFieldBytes: 0, ...overrides }));
    expect(foldBlobs()).toHaveLength(3); // snapshot, delete set, tail
    addInline(w.edit());
    fake.log.length = 0;
}

describe('Storage requests of a fold', () => {
    it('uploads the snapshot, delete set and tail together', async () => {
        const w = writer();
        await foldTwice(w);
        const started = () => fake.log.filter(l => l.startsWith('upload:'));
        let startedBeforeAnyFinished = 0;
        fake.onStorage = async (op) => {
            if (op !== 'upload') return;
            await settle(() => started().length === 3);
            startedBeforeAnyFinished ||= started().length;
        };

        const result = await compact(context({ maxDeleteSetFieldBytes: 0 }));

        expect(result).toMatchObject({ success: true, type: 'snapshot' });
        expect(startedBeforeAnyFinished).toBe(3);
        // Still in order: every blob is stored before the pointers commit.
        const commit = fake.log.findIndex(l => l.startsWith('commit:') && l.includes(`set:${PATH},`));
        expect(commit).toBeGreaterThan(-1);
        expect(fake.log.slice(0, commit).filter(l => l.startsWith('uploaded:'))).toHaveLength(3);
        const main = fake.docs.get(PATH)!;
        expect(foldBlobs().sort()).toEqual([main.snapshotStoragePath, main.deleteSetStoragePath, main.foldTailStoragePath].sort());
    });

    it('waits for the other uploads before it discards them', async () => {
        const w = writer();
        await foldTwice(w);
        const before = foldBlobs();
        fake.onStorage = async (op, path) => {
            if (op !== 'upload') return;
            if (path.includes('/snapshot_v')) throw Object.assign(new Error('quota'), { code: 'storage/quota-exceeded' });
            await new Promise(resolve => setTimeout(resolve, 5));
        };

        const result = await compact(context({ maxDeleteSetFieldBytes: 0 }));

        expect(result.success).toBe(false);
        expect(foldBlobs()).toEqual(before);
    });

    it('deletes the replaced blobs together, without holding the lock', async () => {
        const w = writer();
        await foldTwice(w);
        const replaced = foldBlobs();
        const removing = () => fake.log.filter(l => l.startsWith('remove:'));
        let atOnce = 0;
        let lockHeld = true;
        fake.onStorage = async (op) => {
            if (op !== 'remove') return;
            await settle(() => removing().length === 3 && !fake.docs.has(LOCK));
            atOnce ||= removing().length;
            lockHeld &&= fake.docs.has(LOCK);
        };

        const result = await compact(context({ maxDeleteSetFieldBytes: 0 }));

        expect(result).toMatchObject({ success: true, type: 'snapshot' });
        expect(atOnce).toBe(3);
        expect(lockHeld).toBe(false);
        // They are gone once compact() resolves, and only after the commit.
        expect(foldBlobs().filter(p => replaced.includes(p))).toEqual([]);
        const commit = fake.log.findIndex(l => l.startsWith('commit:') && l.includes(`set:${PATH},`));
        expect(fake.log.findIndex(l => l.startsWith('remove:'))).toBeGreaterThan(commit);
    });
});

describe('downloads of storage-backed updates', () => {
    const downloads = () => fake.log.filter(l => l.startsWith('download:') && l.includes('/large_updates/'));

    it('run a few at a time and merge every update', async () => {
        const w = writer();
        for (let i = 0; i < 40; i++) addOffloaded(w.edit());
        let pending = 0;
        let peak = 0;
        fake.onStorage = async (op) => {
            if (op !== 'download') return;
            peak = Math.max(peak, ++pending);
            await new Promise(resolve => setTimeout(resolve, 0));
            pending--;
        };

        const result = await compact(context());

        expect(result).toMatchObject({ success: true, type: 'snapshot', updatesCompacted: 40 });
        expect(downloads()).toHaveLength(40);
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(8);
        const loaded = new Y.Doc();
        Y.applyUpdate(loaded, fake.blobs.get(fake.docs.get(PATH)!.snapshotStoragePath)!);
        expect(loaded.getMap('m').toJSON()).toEqual(w.ydoc.getMap('m').toJSON());
    });

    it('stop once one of them failed', async () => {
        const w = writer();
        const first = addOffloaded(w.edit());
        for (let i = 0; i < 39; i++) addOffloaded(w.edit());
        fake.blobs.delete(first);

        const result = await compact(context());

        expect(result.success).toBe(false);
        expect(downloads().length).toBeLessThan(20);
    });
});

describe('memory held by a fold', () => {
    setFlagsFromString('--expose-gc');
    const collectGarbage = runInNewContext('gc') as () => void;
    const alive = (blobPath: string) => fake.downloaded.get(blobPath)!.deref() !== undefined;

    it('does not include the replaced snapshot while the new one uploads', async () => {
        const w = writer();
        await foldTwice(w);
        const base = fake.docs.get(PATH)!.snapshotStoragePath;
        const offloaded = addOffloaded(w.edit());
        const held: Record<string, boolean> = {};
        fake.onStorage = async (op, path) => {
            if (op !== 'upload' || !path.includes('/snapshot_v')) return;
            await new Promise(resolve => setTimeout(resolve, 10));
            collectGarbage();
            held.base = alive(base);
            held.offloaded = alive(offloaded);
        };
        const deferredUpdateBlobs: CompactionContext['deferredUpdateBlobs'] = [];

        const result = await compact(context({ maxDeleteSetFieldBytes: 0, deferredUpdateBlobs }));

        expect(result).toMatchObject({ success: true, type: 'snapshot', updatesCompacted: 2 });
        expect(held).toEqual({ base: false, offloaded: true });
        // The payload a re-sent pointer may need back is still kept.
        expect(deferredUpdateBlobs).toEqual([
            { path: offloaded, pointer: expect.anything(), payload: fake.blobs.get(offloaded) },
        ]);
    });
});

describe('base snapshot download', () => {
    const baseDownloads = () => fake.log.filter(l => l.startsWith('download:') && l.includes('/snapshot_v'));

    it('runs beside the history query of a fold', async () => {
        const w = writer();
        await foldTwice(w);
        let downloadingDuringQuery = 0;
        fake.onQuery = async (path) => {
            if (!path.endsWith('/history')) return;
            await settle(() => baseDownloads().length > 0);
            downloadingDuringQuery = baseDownloads().length;
        };

        const result = await compact(context());

        expect(result).toMatchObject({ success: true, type: 'snapshot' });
        expect(downloadingDuringQuery).toBe(1);
        expect(baseDownloads()).toHaveLength(1);
    });

    it('is skipped when there is nothing to fold', async () => {
        const w = writer();
        await foldTwice(w);
        await compact(context({ maxDeleteSetFieldBytes: 0 }));
        fake.log.length = 0;

        const result = await compact(context({ historyFoldThreshold: 8 }));

        expect(result).toMatchObject({ success: true, type: 'none' });
        expect(baseDownloads()).toHaveLength(0);
    });
});
