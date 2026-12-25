/**
 * Initial sync pages through updates and history with a cursor, which must
 * be a committed document: the timestamp of an unacknowledged write is
 * unknown. When a full page yielded no such cursor, the next query was the
 * same one again, so the page was read and buffered over and over until the
 * writes were acknowledged. History never found a cursor behind a pending
 * document at all: it searched one array of snapshots for an object out of
 * another (`QuerySnapshot.docs` builds new ones per access).
 *
 * The SDK is faked at its boundary, including that getter.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { performInitialSync, SyncContext } from '../../src/sync';

const MAX_QUERIES = 20;

interface Row {
    id: string;
    pending: boolean;
    data: Record<string, any>;
}

const server = vi.hoisted(() => ({
    /** Documents of each collection, in query order. */
    updates: [] as any[],
    history: [] as any[],
    /** The collection name of every query, in order. */
    queries: [] as string[],
    /** How often each document's data was read. */
    dataReads: new Map<string, number>(),
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    const snapshotOf = (row: Row) => ({
        id: row.id,
        metadata: { hasPendingWrites: row.pending, fromCache: false },
        data: () => {
            server.dataReads.set(row.id, (server.dataReads.get(row.id) ?? 0) + 1);
            return { ...row.data };
        },
    });
    return {
        ...actual,
        collection: (_db: unknown, _path: string, name: string) => ({ name }),
        doc: () => ({}),
        query: (source: any, ...constraints: any[]) => ({ ...source, constraints }),
        orderBy: () => ({}),
        startAfter: (cursor: any) => {
            if (cursor.metadata.hasPendingWrites) {
                throw new Error('Invalid query: the cursor is an uncommitted server timestamp');
            }
            return { startAfter: cursor };
        },
        limit: (n: number) => ({ limit: n }),
        serverTimestamp: () => ({}),
        getDocs: async (q: any) => {
            server.queries.push(q.name);
            if (server.queries.length > MAX_QUERIES) {
                throw new Error('initial sync keeps reading the same page');
            }
            const rows: Row[] = q.name === 'updates' ? server.updates : server.history;
            const cursor = q.constraints.find((c: any) => c.startAfter)?.startAfter;
            const max = q.constraints.find((c: any) => c.limit).limit;
            const start = cursor ? rows.findIndex(row => row.id === cursor.id) + 1 : 0;
            const page = rows.slice(start, start + max);
            return {
                metadata: { fromCache: false },
                empty: page.length === 0,
                size: page.length,
                // Like the SDK: a new array of new objects on every access
                get docs() { return page.map(snapshotOf); },
                forEach: (fn: (snap: unknown) => void) => page.map(snapshotOf).forEach(fn),
            };
        },
        getDoc: async () => ({ metadata: { fromCache: false }, exists: () => false, data: () => undefined }),
        addDoc: async () => ({ id: 'added' }),
    };
});

/** `count` one-character updates of one client, continuing `text`. */
function typeUpdates(source: Y.Doc, count: number): Uint8Array[] {
    const updates: Uint8Array[] = [];
    const onUpdate = (update: Uint8Array) => updates.push(update);
    source.on('update', onUpdate);
    for (let i = 0; i < count; i++) {
        source.getText('t').insert(source.getText('t').length, 'x');
    }
    source.off('update', onUpdate);
    return updates;
}

/** Rows for `blobs`; the last `pending` of them are unacknowledged writes. */
function rowsOf(prefix: string, field: string, blobs: Uint8Array[], pending: number): Row[] {
    return blobs.map((blob, i) => ({
        id: `${prefix}${i}`,
        pending: i >= blobs.length - pending,
        data: { [field]: Bytes.fromUint8Array(blob) },
    }));
}

function syncContext(doc: Y.Doc): SyncContext {
    return {
        db: {} as any,
        path: 'docs/paging-cursor',
        doc,
        uid: 'reader',
        maxUpdatesThreshold: 50,
        isDestroyed: () => false,
        storage: {} as any,
    };
}

describe('initial sync paging past unacknowledged writes', () => {
    let source: Y.Doc;
    let doc: Y.Doc;

    beforeEach(() => {
        server.updates = [];
        server.history = [];
        server.queries = [];
        server.dataReads.clear();
        source = new Y.Doc();
        doc = new Y.Doc();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        source.destroy();
        doc.destroy();
        vi.restoreAllMocks();
    });

    it('reads a full page of unacknowledged updates once', async () => {
        server.updates = rowsOf('u', 'update', typeUpdates(source, 130), 130);

        const result = await performInitialSync(syncContext(doc));

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        expect(server.queries).toEqual(['updates', 'history']);
        // No cursor: the listener starts at the beginning and delivers all
        expect(result.lastSyncedDoc).toBeNull();
        expect(result.syncedUpdateCount).toBe(0);
        expect(doc.getText('t').length).toBe(100);
    });

    it('does not read the unacknowledged tail of a full page again', async () => {
        server.updates = rowsOf('u', 'update', typeUpdates(source, 120), 90);

        const result = await performInitialSync(syncContext(doc));

        expect(result.success).toBe(true);
        expect(server.queries).toEqual(['updates', 'history']);
        expect(result.lastSyncedDoc?.id).toBe('u29');
        expect(result.syncedUpdateCount).toBe(30);
        expect([...server.dataReads.values()].every(reads => reads === 1)).toBe(true);
    });

    it('still reads every page of committed updates', async () => {
        server.updates = rowsOf('u', 'update', typeUpdates(source, 230), 10);

        const result = await performInitialSync(syncContext(doc));

        expect(result.success).toBe(true);
        expect(server.queries).toEqual(['updates', 'updates', 'updates', 'history']);
        expect(result.lastSyncedDoc?.id).toBe('u219');
        expect(result.syncedUpdateCount).toBe(220);
        expect(doc.getText('t').length).toBe(230);
    });

    it('pages history on from the last committed segment of a full page', async () => {
        const blobs = typeUpdates(source, 140);
        server.history = rowsOf('h', 'segment', blobs, 0);
        server.history[99].pending = true;

        const result = await performInitialSync(syncContext(doc));

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        expect(server.queries).toEqual(['updates', 'history', 'history']);
        expect(result.lastHistoryDoc?.id).toBe('h139');
        expect(doc.getText('t').length).toBe(140);
    });

    it('reads a full page of unacknowledged history once', async () => {
        server.history = rowsOf('h', 'segment', typeUpdates(source, 100), 100);

        const result = await performInitialSync(syncContext(doc));

        expect(result.error).toBeUndefined();
        expect(result.success).toBe(true);
        expect(server.queries).toEqual(['updates', 'history']);
        expect(result.lastHistoryDoc).toBeNull();
        expect(doc.getText('t').length).toBe(100);
    });
});
