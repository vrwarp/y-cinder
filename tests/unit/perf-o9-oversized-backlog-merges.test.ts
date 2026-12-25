/**
 * A backlog holding an offloaded update is merged once, by the fold.
 *
 * An offloaded update is too large for an inline segment by definition,
 * and right after an import the fold's tail is most of the snapshot. Yet
 * the cycle merged the backlog for a delta segment, threw it away, folded,
 * then merged the backlog again for a tail it did not publish either.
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
vi.mock('../../src/merge-utils', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../src/merge-utils')>();
    return { ...actual, mergeUpdatesWithMetaAsync: vi.fn(actual.mergeUpdatesWithMetaAsync) };
});

import { compact, CompactionContext } from '../../src/compaction';
import { minMergedBytes } from '../../src/compaction-policy';
import { mergeUpdatesWithMetaAsync } from '../../src/merge-utils';
import { DEFAULTS } from '../../src/types';
import { server } from './perf-o9-fake-server';

const PATH = 'docs/import';
const BASE = `${PATH}/base.bin`;
const mergeMock = vi.mocked(mergeUpdatesWithMetaAsync);

describe('merges of one compaction cycle', () => {
    let ctx: CompactionContext;
    let doc: Y.Doc;

    beforeEach(() => {
        for (const method of ['log', 'debug', 'warn', 'error'] as const) {
            vi.spyOn(console, method).mockImplementation(() => {});
        }
        server.reset();
        mergeMock.mockClear();
        doc = new Y.Doc();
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

    /** Applies `edit` and returns the update it made. */
    function edit(change: (map: Y.Map<unknown>) => void): Uint8Array {
        const before = Y.encodeStateVector(doc);
        change(doc.getMap('m'));
        return Y.encodeStateAsUpdate(doc, before);
    }

    function seedBase(content: string): void {
        doc.getMap('m').set('base', content);
        server.blobs.set(BASE, Y.encodeStateAsUpdate(doc));
        server.docs.set(PATH, { snapshotStoragePath: BASE, stateVector: toBase64(Y.encodeStateVector(doc)), version: 1 });
    }

    function pending(id: string, update: Uint8Array, offloaded = false): void {
        if (offloaded) server.blobs.set(`${PATH}/large_updates/${id}.bin`, update);
        server.docs.set(`${PATH}/updates/${id}`, {
            createdAt: 1,
            ...(offloaded ? { updateStoragePath: `${PATH}/large_updates/${id}.bin` } : { update: Bytes.fromUint8Array(update) }),
        });
    }

    async function snapshotContent(): Promise<Record<string, unknown>> {
        const reader = new Y.Doc();
        Y.applyUpdate(reader, server.blobs.get(server.docs.get(PATH)!.snapshotStoragePath)!);
        return reader.getMap('m').toJSON();
    }

    it('merges only for the fold when an offloaded update is pending', async () => {
        seedBase('small');
        const large = edit(map => map.set('import', 'x'.repeat(DEFAULTS.INLINE_UPDATE_LIMIT + 1)));
        pending('u1', large, true);
        pending('u2', edit(map => map.set('small', 1)));

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'snapshot', updatesCompacted: 2 });
        expect(mergeMock.mock.calls.map(([, options]) => options?.gc)).toEqual([true]);
        expect(await snapshotContent()).toEqual(doc.getMap('m').toJSON());
        expect(server.docs.get(PATH)!.foldTailStoragePath).toBeUndefined();
    });

    it('still publishes the tail of an offloaded update when the snapshot dwarfs it', async () => {
        seedBase('y'.repeat(3 * DEFAULTS.INLINE_UPDATE_LIMIT));
        pending('u1', edit(map => map.set('import', 'x'.repeat(DEFAULTS.INLINE_UPDATE_LIMIT + 1))), true);

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'snapshot' });
        expect(mergeMock).toHaveBeenCalledTimes(2); // fold and tail
        expect(server.blobs.has(server.docs.get(PATH)!.foldTailStoragePath)).toBe(true);
    });

    it('still writes a delta segment for an ordinary backlog', async () => {
        seedBase('small');
        pending('u1', edit(map => map.set('a', 1)));
        pending('u2', edit(map => map.set('b', 2)));

        const result = await compact(ctx);

        expect(result).toMatchObject({ success: true, type: 'history', updatesCompacted: 2 });
        expect(mergeMock).toHaveBeenCalledTimes(1);
    });

    it('bounds a merge by its largest input', () => {
        expect(minMergedBytes([])).toBe(0);
        expect(minMergedBytes([new Uint8Array(3), new Uint8Array(7), new Uint8Array(5)])).toBe(7);

        const updates = Array.from({ length: 5 }, (_, i) => edit(map => map.set(`k${i}`, 'v'.repeat(i * 10))));
        expect(Y.mergeUpdates(updates).byteLength).toBeGreaterThanOrEqual(minMergedBytes(updates));
    });
});
