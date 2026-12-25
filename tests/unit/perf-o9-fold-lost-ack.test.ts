/**
 * A fold whose commit landed but whose response was lost is a success.
 *
 * The SDK re-runs the transaction body after such a commit. The re-run saw
 * the version its own commit had bumped, took it for a race with another
 * compactor and failed the cycle, so the replaced snapshot (O(document))
 * and the blobs of the deleted pointer documents stayed in billed Storage
 * for good.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { toBase64 } from 'lib0/buffer';

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));

import { compact, CompactionContext } from '../../src/compaction';
import { UpdateBlobReclaim } from '../../src/storage-blobs';
import { server, Write } from './perf-o9-fake-server';

const PATH = 'docs/fold';
const LOCK = `${PATH}/metadata/lock_compaction`;

const isFold = (writes: Write[]) => writes.some(w => w.op === 'set' && w.path === PATH);

describe('fold commit whose response was lost', () => {
    let deferredUpdateBlobs: UpdateBlobReclaim[];
    let ctx: CompactionContext;

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'debug').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        server.reset();

        const doc = new Y.Doc();
        const map = doc.getMap('m');
        map.set('base', 'x'.repeat(500));
        const base = Y.encodeStateAsUpdate(doc);
        const baseVector = Y.encodeStateVector(doc);
        server.blobs.set(`${PATH}/old.bin`, base);
        server.docs.set(PATH, { snapshotStoragePath: `${PATH}/old.bin`, stateVector: toBase64(baseVector), version: 3 });

        map.set('inline', 1);
        const inline = Y.encodeStateAsUpdate(doc, baseVector);
        const inlineVector = Y.encodeStateVector(doc);
        server.docs.set(`${PATH}/updates/u1`, { update: Bytes.fromUint8Array(inline), createdAt: 1 });
        map.set('large', 2);
        server.blobs.set(`${PATH}/large_updates/u2.bin`, Y.encodeStateAsUpdate(doc, inlineVector));
        server.docs.set(`${PATH}/updates/u2`, { updateStoragePath: `${PATH}/large_updates/u2.bin`, createdAt: 2 });

        deferredUpdateBlobs = [];
        ctx = {
            db: {} as any,
            storage: {} as any,
            path: PATH,
            uid: 'me',
            lockTTL: 60_000,
            compactionLimit: 200,
            isDestroyed: () => false,
            cachedClockOffset: 0,
            historyFoldThreshold: 1,
            deferredUpdateBlobs,
        };
    });

    it('reports the fold it committed and reclaims what it replaced', async () => {
        let commits = 0;
        server.onCommit = writes => isFold(writes) && ++commits === 1 ? 'lost-ack' : null;

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'snapshot', updatesCompacted: 2, historySegmentsMerged: 0, previousVersion: 3 });
        expect(commits).toBe(1); // the re-run wrote nothing
        const main = server.docs.get(PATH)!;
        expect(main.version).toBe(4);
        expect(server.blobs.has(main.snapshotStoragePath)).toBe(true);
        expect(server.blobs.has(`${PATH}/old.bin`)).toBe(false);
        expect(deferredUpdateBlobs.map(b => b.path)).toEqual([`${PATH}/large_updates/u2.bin`]);
    });

    it('reports it even when the lock was taken over before the re-run', async () => {
        server.onCommit = writes => {
            if (!isFold(writes)) return null;
            queueMicrotask(() => server.docs.set(LOCK, { owner: 'someone-else', createdAt: Date.now() }));
            return 'lost-ack';
        };

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'snapshot' });
        expect(server.blobs.has(`${PATH}/old.bin`)).toBe(false);
    });

    it('still aborts when another client committed the version', async () => {
        server.onCommit = writes => {
            if (!isFold(writes)) return null;
            server.docs.set(PATH, { ...server.docs.get(PATH), snapshotStoragePath: `${PATH}/theirs.bin`, version: 4 });
            return 'contention';
        };

        const result = await compact(ctx);

        expect(result.success).toBe(false);
        expect(result.error?.message).toContain('Document version changed');
        expect(server.docs.get(PATH)!.snapshotStoragePath).toBe(`${PATH}/theirs.bin`);
        expect(server.list(`${PATH}/updates`)).toHaveLength(2);
    });
});
