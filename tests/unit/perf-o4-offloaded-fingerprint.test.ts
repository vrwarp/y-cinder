/**
 * The snapshot listener and a delete-set fingerprint offloaded to Storage.
 *
 * A client whose clocks cover a new fold skips the snapshot, so the
 * fingerprint is the only path left for the fold's deletions (the fold
 * deleted the update documents). A transient download failure was only
 * logged and the fold counted as processed: the deletions never arrived for
 * the rest of the session. The blob was also applied for a listener that
 * had stopped, or a delivery a newer fold had already replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rec = vi.hoisted(() => ({
    listeners: [] as ((snapshot: any) => unknown)[],
    downloads: [] as string[],
    /** Settles the download of a path, in request order */
    pending: new Map<string, { resolve: (blob: Uint8Array) => void; reject: (err: unknown) => void }[]>(),
    applied: 0,
}));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        applyUpdate: (doc: InstanceType<typeof actual.Doc>, update: Uint8Array, origin?: unknown) => {
            // Folding the test's updates applies them without an origin
            if (origin !== undefined) rec.applied++;
            return actual.applyUpdate(doc, update, origin);
        },
    };
});

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        doc: () => ({}),
        onSnapshot: (_target: unknown, next: (snapshot: any) => unknown) => {
            rec.listeners.push(next);
            return () => undefined;
        },
    };
});

vi.mock('@firebase/storage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/storage')>();
    return {
        ...actual,
        ref: (_storage: unknown, path: string) => ({ path }),
        getBytes: (r: { path: string }) => {
            rec.downloads.push(r.path);
            return new Promise<ArrayBuffer>((resolve, reject) => {
                const waiting = rec.pending.get(r.path) ?? [];
                waiting.push({ resolve: blob => resolve(blob.slice().buffer), reject });
                rec.pending.set(r.path, waiting);
            });
        },
    };
});

import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { createSnapshotListener, SyncContext } from '../../src/sync';
import { mergeUpdatesWithMeta } from '../../src/merge-core';

const transient = () => Object.assign(new Error('retry limit exceeded'), { code: 'storage/retry-limit-exceeded' });
const missing = () => Object.assign(new Error('not found'), { code: 'storage/object-not-found' });

describe('snapshot listener: offloaded delete-set fingerprint', () => {
    let writer: Y.Doc;
    let updates: Uint8Array[];
    let reader: Y.Doc;
    let unsubscribe: () => void;

    beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => { });
        rec.listeners = [];
        rec.downloads = [];
        rec.pending.clear();
        writer = new Y.Doc();
        updates = [];
        writer.on('update', (u: Uint8Array) => { updates.push(u); });
        writer.getText('t').insert(0, 'hello world');
        reader = new Y.Doc();
        Y.applyUpdate(reader, updates[0]);
        unsubscribe = createSnapshotListener({
            db: {}, storage: {}, path: 'docs/offloaded-fingerprint', doc: reader, uid: 'reader',
            maxUpdatesThreshold: 50, isDestroyed: () => false, getEpoch: () => 0,
        } as unknown as SyncContext, 1);
        rec.applied = 0;
    });

    afterEach(() => {
        unsubscribe();
        writer.destroy();
        reader.destroy();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    /** Folds everything written so far; returns the fingerprint blob. */
    function deliverFold(version: number): Uint8Array {
        const { stateVector, dsUpdate } = mergeUpdatesWithMeta(updates, { gc: true });
        const data = {
            version,
            epoch: 0,
            stateVector: toBase64(stateVector),
            snapshotStoragePath: `snapshot_v${version}`,
            deleteSetStoragePath: `ds_v${version}`,
        };
        void rec.listeners[0]({ exists: () => true, data: () => data });
        return dsUpdate!;
    }

    it('retries a transient failure: the deletions still arrive', async () => {
        writer.getText('t').delete(0, 6);
        const fingerprint = deliverFold(2);
        rec.pending.get('ds_v2')![0].reject(transient());
        await vi.advanceTimersByTimeAsync(60_000);

        expect(rec.downloads).toEqual(['ds_v2', 'ds_v2']);
        rec.pending.get('ds_v2')![1].resolve(fingerprint);
        await vi.advanceTimersByTimeAsync(0);
        expect(reader.getText('t').toString()).toBe('world');
    });

    it('gives up on a missing blob without retrying', async () => {
        writer.getText('t').delete(0, 6);
        deliverFold(2);
        rec.pending.get('ds_v2')![0].reject(missing());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(rec.downloads).toEqual(['ds_v2']);
        expect(rec.applied).toBe(0);
    });

    it('is not downloaded when the snapshot is: that carries every deletion', async () => {
        writer.getText('t').insert(11, '!');
        writer.getText('t').delete(0, 6);
        deliverFold(2);
        expect(rec.downloads).toEqual(['snapshot_v2']);

        rec.pending.get('snapshot_v2')![0].resolve(Y.encodeStateAsUpdate(writer));
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => expect(reader.getText('t').toString()).toBe('world!'));
        expect(rec.downloads).toEqual(['snapshot_v2']);
    });

    it('still brings the deletions when the snapshot is lost', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => { });
        writer.getText('t').insert(11, '!');
        writer.getText('t').delete(0, 6);
        const fingerprint = deliverFold(2);
        rec.pending.get('snapshot_v2')![0].reject(missing());
        await vi.advanceTimersByTimeAsync(0);

        expect(rec.downloads).toEqual(['snapshot_v2', 'ds_v2']);
        rec.pending.get('ds_v2')![0].resolve(fingerprint);
        await vi.advanceTimersByTimeAsync(0);
        expect(reader.getText('t').toString()).toBe('world');
    });

    it('a delivery replaced by a newer fold neither applies nor retries', async () => {
        writer.getText('t').delete(0, 6);
        const older = deliverFold(2);
        writer.getText('t').delete(0, 1);
        const newer = deliverFold(3);

        rec.pending.get('ds_v3')![0].resolve(newer);
        await vi.advanceTimersByTimeAsync(0);
        expect(reader.getText('t').toString()).toBe('orld');
        expect(rec.applied).toBe(1);

        rec.pending.get('ds_v2')![0].resolve(older);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(rec.applied).toBe(1);
        expect(rec.downloads).toEqual(['ds_v2', 'ds_v3']);
    });

    it('applies nothing once the listener is unsubscribed', async () => {
        writer.getText('t').delete(0, 6);
        const fingerprint = deliverFold(2);
        unsubscribe();
        rec.pending.get('ds_v2')![0].resolve(fingerprint);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(rec.applied).toBe(0);
        expect(reader.getText('t').toString()).toBe('hello world');
    });
});
