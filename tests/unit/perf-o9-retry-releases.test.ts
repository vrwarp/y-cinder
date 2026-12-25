/**
 * A compaction retry starts only after the failed attempt has ended.
 *
 * The retry used to run inside the failed attempt's catch block. That kept
 * the lock through the backoff (no other client could compact meanwhile)
 * and kept the attempt's locals reachable, so up to MAX_RETRIES attempts
 * piled up their downloaded base snapshot, sources and merged candidate.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { toBase64 } from 'lib0/buffer';

const { onBackoff } = vi.hoisted(() => ({ onBackoff: { run: () => {} } }));

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));
vi.mock('../../src/utils', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../src/utils')>(),
    wait: async () => onBackoff.run(),
}));

import { compact, CompactionContext } from '../../src/compaction';
import { server, Write } from './perf-o9-fake-server';

setFlagsFromString('--expose-gc');
const gc: () => void = runInNewContext('gc');

const PATH = 'docs/retry';
const LOCK = `${PATH}/metadata/lock_compaction`;
const BASE = `${PATH}/base.bin`;

const isFold = (writes: Write[]) => writes.some(w => w.op === 'set' && w.path === PATH);

describe('compaction retry after a transient failure', () => {
    let ctx: CompactionContext;

    beforeEach(() => {
        for (const method of ['log', 'debug', 'warn', 'error'] as const) {
            vi.spyOn(console, method).mockImplementation(() => {});
        }
        server.reset();
        onBackoff.run = () => {};

        const doc = new Y.Doc();
        const map = doc.getMap('m');
        map.set('base', 'x'.repeat(2000));
        const baseVector = Y.encodeStateVector(doc);
        server.blobs.set(BASE, Y.encodeStateAsUpdate(doc));
        server.docs.set(PATH, { snapshotStoragePath: BASE, stateVector: toBase64(baseVector), version: 1 });
        map.set('new', 1);
        server.docs.set(`${PATH}/updates/u1`, { update: Bytes.fromUint8Array(Y.encodeStateAsUpdate(doc, baseVector)), createdAt: 1 });

        // The first attempt fails at its very end, with everything in hand
        let commits = 0;
        server.onCommit = writes => isFold(writes) && ++commits === 1
            ? Object.assign(new Error('unavailable'), { name: 'FirebaseError', code: 'unavailable' })
            : null;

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
        };
    });

    it('does not hold the lock during the backoff', async () => {
        const heldDuringBackoff: boolean[] = [];
        onBackoff.run = () => { heldDuringBackoff.push(server.docs.has(LOCK)); };

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'snapshot', updatesCompacted: 1 });
        expect(heldDuringBackoff).toEqual([false]);
        expect(server.docs.has(LOCK)).toBe(false);
    });

    it('leaves the compaction to a client that took over during the backoff', async () => {
        onBackoff.run = () => { server.docs.set(LOCK, { owner: 'someone-else', createdAt: Date.now() }); };

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'none', updatesCompacted: 0 });
        expect(server.docs.get(LOCK)!.owner).toBe('someone-else');
    });

    it('does not keep the failed attempt\'s base snapshot alive', async () => {
        const downloads: WeakRef<ArrayBuffer>[] = [];
        server.onDownload = (path, buffer) => { if (path === BASE) downloads.push(new WeakRef(buffer)); };

        const aliveDuringRetry: boolean[] = [];
        let attempt = 0;
        ctx.testHooks = {
            beforeTransaction: async () => {
                if (++attempt < 2) return;
                await new Promise(resolve => setTimeout(resolve, 0));
                gc();
                aliveDuringRetry.push(downloads[0].deref() !== undefined);
            },
        };

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'snapshot' });
        expect(downloads).toHaveLength(2);
        expect(aliveDuringRetry).toEqual([false]);
    });
});
