/**
 * A delta commit whose response was lost must not write its segment twice.
 *
 * The SDK re-runs the transaction body after such a commit, and the body
 * used to pick a new segment id on every run: the re-run committed a
 * second copy of the segment (up to ~1 MB), which every client then
 * downloaded and which used up a fold slot.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';

vi.mock('@firebase/firestore', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/firestore')>(),
    ...(await import('./perf-o9-fake-server')).fakeFirestore,
}));
vi.mock('@firebase/storage', async (importOriginal) => ({
    ...await importOriginal<typeof import('@firebase/storage')>(),
    ...(await import('./perf-o9-fake-server')).fakeStorage,
}));

import { compact, CompactionContext } from '../../src/compaction';
import { server, Write } from './perf-o9-fake-server';

const PATH = 'docs/delta';

const isDelta = (writes: Write[]) => writes.some(w => w.op === 'set' && w.path.startsWith(`${PATH}/history/`));

describe('delta commit whose response was lost', () => {
    let ctx: CompactionContext;
    let expected: Record<string, unknown>;

    beforeEach(() => {
        for (const method of ['log', 'debug', 'warn', 'error'] as const) {
            vi.spyOn(console, method).mockImplementation(() => {});
        }
        server.reset();

        const doc = new Y.Doc();
        const map = doc.getMap('m');
        server.docs.set(PATH, { snapshotStoragePath: `${PATH}/base.bin`, version: 1 });
        for (let i = 0; i < 3; i++) {
            const before = Y.encodeStateVector(doc);
            map.set(`k${i}`, i);
            server.docs.set(`${PATH}/updates/u${i}`, { update: Bytes.fromUint8Array(Y.encodeStateAsUpdate(doc, before)), createdAt: i });
        }
        expected = map.toJSON();

        ctx = {
            db: {} as any,
            storage: {} as any,
            path: PATH,
            uid: 'me',
            lockTTL: 60_000,
            compactionLimit: 200,
            isDestroyed: () => false,
            cachedClockOffset: 0,
        };
    });

    function expectOneCompleteSegment(): void {
        const segments = server.list(`${PATH}/history`);
        expect(segments).toHaveLength(1);
        const reader = new Y.Doc();
        Y.applyUpdate(reader, (segments[0][1].segment as Bytes).toUint8Array());
        expect(reader.getMap('m').toJSON()).toEqual(expected);
        expect(server.list(`${PATH}/updates`)).toHaveLength(0);
    }

    it('keeps the one segment that was committed', async () => {
        let commits = 0;
        server.onCommit = writes => isDelta(writes) && ++commits === 1 ? 'lost-ack' : null;

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'history', updatesCompacted: 3 });
        expect(commits).toBe(1); // the re-run wrote nothing
        expectOneCompleteSegment();
    });

    it('commits on the re-run when the first commit was rejected', async () => {
        let commits = 0;
        server.onCommit = writes => isDelta(writes) && ++commits === 1 ? 'contention' : null;

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'history', updatesCompacted: 3 });
        expect(commits).toBe(2);
        expectOneCompleteSegment();
    });

    it('reads nothing but the lock when the first commit goes through', async () => {
        await compact(ctx);

        expect(server.calls.filter(c => c.startsWith('txGet ')).every(c => c.endsWith('/lock_compaction'))).toBe(true);
        expectOneCompleteSegment();
    });
});
