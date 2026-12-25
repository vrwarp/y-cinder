/**
 * Initial sync downloaded storage-backed updates one at a time, so a
 * backlog of N of them cost N Cloud Storage round trips in a row before
 * anything was applied. They are downloaded in parallel now, within a
 * bound, and before history is read: a compaction reclaims a blob only
 * after its content reached the tiers read later.
 *
 * The SDK is faked at its boundary; downloads settle when the test says so.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';
import { performInitialSync, SyncContext } from '../../src/sync';
import { aggregateClockEnds, extractClockEnds } from '../../src/update-metadata';

interface Download {
    path: string;
    settle: () => void;
}

const server = vi.hoisted(() => ({
    /** Update documents, in createdAt order. */
    updates: [] as Record<string, any>[],
    /** Cloud Storage objects by path. */
    blobs: new Map<string, Uint8Array>(),
    /** Error codes downloads fail with, by path. */
    failures: new Map<string, string>(),
    /** Reads and finished downloads, in order. */
    log: [] as string[],
    /** Downloads waiting to be settled, and how many ever started. */
    waiting: [] as Download[],
    started: 0,
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        collection: (_db: unknown, _path: string, name: string) => ({ name }),
        doc: () => ({}),
        query: (source: any, ...constraints: any[]) => ({ ...source, constraints }),
        orderBy: () => ({}),
        startAfter: (cursor: any) => ({ startAfter: cursor }),
        limit: (n: number) => ({ limit: n }),
        serverTimestamp: () => ({}),
        getDocs: async (q: any) => {
            server.log.push(q.name);
            const rows = q.name === 'updates' ? server.updates : [];
            const cursor = q.constraints.find((c: any) => c.startAfter)?.startAfter;
            const max = q.constraints.find((c: any) => c.limit).limit;
            const start = cursor ? cursor.index + 1 : 0;
            const docs = rows.slice(start, start + max).map((row, i) => ({
                index: start + i,
                metadata: { hasPendingWrites: false, fromCache: false },
                data: () => ({ ...row }),
            }));
            return { metadata: { fromCache: false }, docs, size: docs.length, empty: docs.length === 0 };
        },
        getDoc: async () => ({ metadata: { fromCache: false }, exists: () => false, data: () => undefined }),
        addDoc: async () => {
            server.log.push('push');
            return { id: 'added' };
        },
    };
});

vi.mock('@firebase/storage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/storage')>();
    return {
        ...actual,
        ref: (_storage: unknown, path: string) => ({ fullPath: path }),
        getBytes: ({ fullPath: path }: { fullPath: string }) => new Promise((resolve, reject) => {
            server.started++;
            server.waiting.push({
                path,
                settle: () => {
                    const code = server.failures.get(path);
                    server.log.push(path);
                    if (code) reject(Object.assign(new Error(code), { code }));
                    else resolve(server.blobs.get(path)!.slice().buffer);
                },
            });
        }),
    };
});

/** Lets everything that is not waiting for a download run. */
const settled = () => new Promise(resolve => setTimeout(resolve, 0));

/** Settles the waiting downloads, last started first, until none is left. */
async function serveDownloads(): Promise<number> {
    let mostAtOnce = 0;
    for (await settled(); server.waiting.length > 0; await settled()) {
        mostAtOnce = Math.max(mostAtOnce, server.waiting.length);
        server.waiting.splice(0).reverse().forEach(download => download.settle());
    }
    return mostAtOnce;
}

describe('initial sync downloads of storage-backed updates', () => {
    const TOTAL = 20;
    let source: Y.Doc;
    let doc: Y.Doc;
    let destroyed: boolean;

    const syncContext = (): SyncContext => ({
        db: {} as any,
        path: 'docs/parallel-downloads',
        doc,
        uid: 'reader',
        maxUpdatesThreshold: 50,
        isDestroyed: () => destroyed,
        storage: {} as any,
    });

    beforeEach(() => {
        server.updates = [];
        server.blobs.clear();
        server.failures.clear();
        server.log = [];
        server.waiting = [];
        server.started = 0;
        destroyed = false;
        source = new Y.Doc();
        doc = new Y.Doc();
        source.on('update', (update: Uint8Array) => {
            const path = `blob${server.updates.length}`;
            server.blobs.set(path, update);
            server.updates.push({ updateStoragePath: path, createdBy: 'writer', ...aggregateClockEnds(extractClockEnds(update)) });
        });
        // Each update depends on the one before it
        for (let i = 0; i < TOTAL; i++) {
            source.getText('t').insert(i, String.fromCharCode(97 + i));
        }
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        source.destroy();
        doc.destroy();
        vi.restoreAllMocks();
    });

    it('downloads several at once, within a bound, and all of them before history is read', async () => {
        const sync = performInitialSync(syncContext());
        const mostAtOnce = await serveDownloads();
        const result = await sync;

        expect(result.success).toBe(true);
        expect(result.updatesApplied).toBe(TOTAL);
        expect(result.syncedUpdateCount).toBe(TOTAL);
        expect(doc.getText('t').toString()).toBe(source.getText('t').toString());
        expect(doc.store.pendingStructs).toBeNull();
        expect(server.started).toBe(TOTAL);
        expect(mostAtOnce).toBeGreaterThan(1);
        expect(mostAtOnce).toBeLessThanOrEqual(6);
        // Everything downloaded counts as server evidence: nothing is pushed
        expect(server.log.indexOf('history')).toBe(TOTAL + 1);
        expect(server.log).not.toContain('push');
    });

    it('skips only the update whose blob is gone', async () => {
        server.failures.set(`blob${TOTAL - 1}`, 'storage/object-not-found');

        const sync = performInitialSync(syncContext());
        await serveDownloads();
        const result = await sync;

        expect(result.success).toBe(true);
        expect(result.updatesApplied).toBe(TOTAL - 1);
        expect(doc.getText('t').toString()).toBe(source.getText('t').toString().slice(0, -1));
    });

    it('fails on a transient error, without starting further downloads', async () => {
        server.failures.set('blob2', 'storage/retry-limit-exceeded');

        const sync = performInitialSync(syncContext());
        const mostAtOnce = await serveDownloads();
        const result = await sync;

        expect(result.success).toBe(false);
        expect((result.error as any)?.code).toBe('storage/retry-limit-exceeded');
        expect(server.log).not.toContain('history');
        // blob0 to blob2, and those that ran beside them
        expect(server.started).toBeLessThanOrEqual(3 + mostAtOnce);
        expect(doc.getText('t').toString()).toBe('');
    });

    it('stops downloading once the provider is destroyed', async () => {
        const sync = performInitialSync(syncContext());
        await settled();
        const startedBefore = server.started;
        destroyed = true;
        await serveDownloads();
        const result = await sync;

        expect(result.success).toBe(false);
        expect(result.error).toBeUndefined();
        expect(server.started).toBe(startedBefore);
        expect(startedBefore).toBeLessThan(TOTAL);
        expect(server.log).not.toContain('history');
        expect(server.log).not.toContain('push');
        expect(doc.getText('t').toString()).toBe('');
    });
});
