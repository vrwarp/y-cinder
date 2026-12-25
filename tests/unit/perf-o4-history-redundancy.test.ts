/**
 * A history segment merged from updates the client already received through
 * the update listener must be skipped, not decoded and applied again.
 *
 * The history listener judged redundancy by a state vector taken when it
 * was attached and advanced only by its own applies. The updates a delta
 * compaction merges reach every online client through the update listener
 * first, so to that map each segment looked new and all of it was applied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => ({
    /** Origins handed to Y.applyUpdate while a delivery is processed */
    applied: [] as unknown[],
    listeners: [] as ((snapshot: any) => void)[],
}));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        applyUpdate: (doc: InstanceType<typeof actual.Doc>, update: Uint8Array, origin?: unknown) => {
            probe.applied.push(origin);
            return actual.applyUpdate(doc, update, origin);
        },
    };
});

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        collection: () => ({}),
        query: () => ({}),
        orderBy: () => ({}),
        startAfter: () => ({}),
        onSnapshot: (_target: unknown, next: (snapshot: any) => void) => {
            probe.listeners.push(next);
            return () => undefined;
        },
    };
});

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { toBase64 } from 'lib0/buffer';
import { createHistoryListener, SyncContext } from '../../src/sync';
import { FIREBASE_ORIGINS } from '../../src/types';
import { writeStateVector } from '../../src/utils';

/** The segment a delta compaction of `updates` writes. */
function segmentOf(updates: Uint8Array[], hasDeletions: boolean) {
    const merged = Y.mergeUpdates(updates);
    return {
        segment: Bytes.fromUint8Array(merged),
        // A segment's vector holds clock ends, not contiguous coverage
        stateVector: toBase64(writeStateVector(Y.parseUpdateMeta(merged).to)),
        hasDeletions,
        epoch: 0,
    };
}

function deliver(...segments: Record<string, unknown>[]): void {
    probe.applied = [];
    probe.listeners[0]({
        metadata: { fromCache: false },
        docChanges: () => segments.map((data, i) => ({ type: 'added', doc: { id: `segment-${i}`, data: () => data } })),
    });
}

describe('history segment redundancy', () => {
    let writer: Y.Doc;
    let updates: Uint8Array[];
    let reader: Y.Doc;

    beforeEach(() => {
        probe.listeners = [];
        writer = new Y.Doc();
        updates = [];
        writer.on('update', (u: Uint8Array) => { updates.push(u); });
        reader = new Y.Doc();
        createHistoryListener({
            db: {}, storage: {}, path: 'docs/history-redundancy', doc: reader, uid: 'reader',
            maxUpdatesThreshold: 50, isDestroyed: () => false, getEpoch: () => 0,
        } as unknown as SyncContext, null);
    });

    afterEach(() => {
        writer.destroy();
        reader.destroy();
    });

    it('skips a segment whose updates arrived live after the listener was attached', () => {
        writer.getText('t').insert(0, 'hello');
        writer.getText('t').insert(5, ' world');
        updates.forEach(u => Y.applyUpdate(reader, u, FIREBASE_ORIGINS.UPDATE));

        deliver(segmentOf(updates, false));

        expect(probe.applied).toEqual([]);
        expect(reader.getText('t').toString()).toBe('hello world');
    });

    it('still applies a segment with content the client lacks, or with deletions', () => {
        writer.getText('t').insert(0, 'hello');
        Y.applyUpdate(reader, updates[0], FIREBASE_ORIGINS.UPDATE);
        writer.getText('t').insert(5, ' world');

        deliver(segmentOf(updates, false));
        expect(probe.applied).toEqual([FIREBASE_ORIGINS.HISTORY]);
        expect(reader.getText('t').toString()).toBe('hello world');

        // Covered clocks cannot prove that a deletion is known
        writer.getText('t').delete(0, 6);
        deliver(segmentOf(updates, true));
        expect(probe.applied).toEqual([FIREBASE_ORIGINS.HISTORY]);
        expect(reader.getText('t').toString()).toBe('world');
    });

    it('applies the segment that fills a gap left by one of the same delivery', () => {
        writer.getText('t').insert(0, 'a');
        writer.getText('t').insert(1, 'b');
        writer.getText('t').insert(2, 'c');

        // [1, 3) first: it waits for [0, 1), which must not look redundant
        deliver(segmentOf(updates.slice(1), false), segmentOf(updates.slice(0, 1), false));

        expect(probe.applied).toHaveLength(2);
        expect(reader.getText('t').toString()).toBe('abc');
    });
});
