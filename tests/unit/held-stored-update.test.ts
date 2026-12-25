/**
 * A storage-backed update whose structs the local doc already holds was
 * downloaded again at every initial sync until a compaction took it. Its
 * pointer now describes the blob, so only its existence is checked.
 *
 * The SDK is faked at its boundary.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Y from 'yjs';
import { performInitialSync, SyncContext } from '../../src/sync';
import { aggregateClockEnds, extractClockEnds, updateEndsWithDeletions } from '../../src/update-metadata';
import { buildServerCoverage, describeStoredUpdate, heldStoredUpdate } from '../../src/sync-helpers';

const server = vi.hoisted(() => ({
    updates: [] as Record<string, any>[],
    blobs: new Map<string, Uint8Array>(),
    downloads: [] as string[],
    checks: [] as string[],
    pushed: [] as Record<string, any>[],
}));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    collection: (_db: unknown, _path: string, name: string) => ({ name }),
    doc: () => ({}),
    query: (source: any) => source,
    orderBy: () => ({}),
    startAfter: () => ({}),
    limit: () => ({}),
    serverTimestamp: () => ({}),
    getDocs: async (q: any) => {
        const docs = (q.name === 'updates' ? server.updates : []).map(row => ({
            metadata: { hasPendingWrites: false, fromCache: false },
            data: () => ({ ...row }),
        }));
        return { metadata: { fromCache: false }, docs, size: docs.length, empty: docs.length === 0 };
    },
    getDoc: async () => ({ metadata: { fromCache: false }, exists: () => false, data: () => undefined }),
    addDoc: async (_ref: unknown, data: Record<string, any>) => {
        server.pushed.push(data);
        return { id: 'added' };
    },
}));

vi.mock('@firebase/storage', async (importOriginal) => {
    const read = (path: string) => {
        const blob = server.blobs.get(path);
        if (!blob) throw Object.assign(new Error('gone'), { code: 'storage/object-not-found' });
        return blob;
    };
    return {
        ...await importOriginal<typeof import('@firebase/storage')>(),
        ref: (_storage: unknown, path: string) => ({ fullPath: path }),
        getBytes: async ({ fullPath }: { fullPath: string }) => {
            server.downloads.push(fullPath);
            return read(fullPath).slice().buffer;
        },
        getMetadata: async ({ fullPath }: { fullPath: string }) => {
            server.checks.push(fullPath);
            read(fullPath);
            return {};
        },
    };
});

/** Stores `update` as a large update: blob plus pointer. */
function store(update: Uint8Array, described = true): void {
    const path = `blob${server.updates.length}`;
    server.blobs.set(path, update);
    server.updates.push({
        updateStoragePath: path,
        createdBy: 'writer',
        ...aggregateClockEnds(extractClockEnds(update)),
        ...(updateEndsWithDeletions(update) ? { hasDeletions: true } : {}),
        ...(described ? describeStoredUpdate(update) : {}),
    });
}

describe('storage-backed updates the local doc already holds', () => {
    let source: Y.Doc;
    let doc: Y.Doc;

    const sync = (overrides: Partial<SyncContext> = {}) => performInitialSync({
        db: {} as any, path: 'docs/held', doc, uid: 'reader', maxUpdatesThreshold: 50,
        isDestroyed: () => false, storage: {} as any, ...overrides,
    });

    beforeEach(() => {
        server.updates = [];
        server.blobs.clear();
        server.downloads = [];
        server.checks = [];
        server.pushed = [];
        source = new Y.Doc();
        doc = new Y.Doc();
        source.getText('t').insert(0, 'hello world');
        for (const method of ['error', 'log', 'warn'] as const) vi.spyOn(console, method).mockImplementation(() => undefined);
    });

    afterEach(() => {
        source.destroy();
        doc.destroy();
        vi.restoreAllMocks();
    });

    it('are checked, not downloaded, and still count as server coverage', async () => {
        store(Y.encodeStateAsUpdate(source));
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));

        expect(await sync()).toMatchObject({ success: true, localUpdatesPushed: false });
        expect(server.downloads).toEqual([]);
        expect(server.checks).toEqual(['blob0']);
        expect(server.pushed).toEqual([]);
    });

    it('still bring in the deletions the local doc missed', async () => {
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
        source.getText('t').delete(0, 6);
        store(Y.encodeStateAsUpdate(source));

        await sync();
        expect(server.downloads).toEqual([]);
        expect(doc.getText('t').toString()).toBe('world');
        expect(server.pushed).toEqual([]);
    });

    it('are pushed again when the blob is gone', async () => {
        store(Y.encodeStateAsUpdate(source));
        server.blobs.clear();
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));

        expect(await sync()).toMatchObject({ success: true, localUpdatesPushed: true });
        expect(server.pushed).toHaveLength(1);
    });

    it('are downloaded when the doc lacks part of them', async () => {
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
        source.getText('t').insert(11, '!');
        store(Y.encodeStateAsUpdate(source));

        await sync();
        expect(server.downloads).toEqual(['blob0']);
        expect(doc.getText('t').toString()).toBe('hello world!');
    });

    it('are downloaded when an earlier release wrote the pointer', async () => {
        store(Y.encodeStateAsUpdate(source), false);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));

        await sync();
        expect(server.downloads).toEqual(['blob0']);
    });

    it('wait for local persistence instead of being downloaded', async () => {
        store(Y.encodeStateAsUpdate(source));
        const localReady = new Promise<void>(resolve => setTimeout(() => {
            Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
            resolve();
        }, 5));

        await sync({ localReady });
        expect(server.downloads).toEqual([]);
    });

    it('prove the same coverage as the blob, gaps included', () => {
        const parts: Uint8Array[] = [];
        source.on('update', (u: Uint8Array) => parts.push(u));
        for (const char of 'abc') source.getText('t').insert(0, char);
        const gapped = Y.mergeUpdates([parts[0], parts[2]]);
        const fields = describeStoredUpdate(gapped);
        expect(fields.structRuns).toEqual([source.clientID, 11, 12, source.clientID, 13, 14]);
        expect(heldStoredUpdate(fields, source)).toBe(true);

        const before = new Map([[source.clientID, 11]]);
        const viaBlob = buildServerCoverage(before, [{ type: 'update', data: { update: gapped }, priority: 3 }]);
        const viaFields = buildServerCoverage(before, [{
            type: 'update', data: { ...fields, update: fields.deleteSet }, priority: 3, held: true,
        }]);
        expect(viaFields).toEqual(viaBlob);
        expect(viaFields.get(source.clientID)).toBe(12);
    });

    it('go undescribed when the description would be large', () => {
        const map = source.getMap('m');
        for (let i = 0; i < 201; i++) {
            const other = new Y.Doc();
            other.getMap('m').set(`k${i}`, i);
            Y.applyUpdate(source, Y.encodeStateAsUpdate(other));
            other.destroy();
        }
        expect(map.size).toBe(201);
        expect(describeStoredUpdate(Y.encodeStateAsUpdate(source))).toEqual({});
    });
});
