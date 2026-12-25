/**
 * The history listener judges a segment's redundancy against the document's
 * live clocks, like the update listener.
 *
 * It read the whole state vector for every delivery (sorted, encoded and
 * decoded again, one entry per session ever run on the document), and
 * rebuilt it per applied segment for as long as any struct was parked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const rec = vi.hoisted(() => ({
    deliver: null as ((snapshot: unknown) => void) | null,
    /** Origins handed to Y.applyUpdate */
    applied: [] as unknown[],
}));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        encodeStateVector: vi.fn(actual.encodeStateVector),
        applyUpdate: (doc: InstanceType<typeof actual.Doc>, update: Uint8Array, origin?: unknown) => {
            rec.applied.push(origin);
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
        onSnapshot: (_target: unknown, next: (snapshot: unknown) => void) => {
            rec.deliver = next;
            return () => undefined;
        },
    };
});

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { toBase64 } from 'lib0/buffer';
import { createHistoryListener, type SyncContext } from '../../src/sync';
import { FIREBASE_ORIGINS } from '../../src/types';
import { writeStateVector } from '../../src/utils';

const segment = (update: Uint8Array) => ({
    segment: Bytes.fromUint8Array(update),
    stateVector: toBase64(writeStateVector(Y.parseUpdateMeta(update).to)),
    hasDeletions: false,
    epoch: 0,
});

function deliver(...updates: Uint8Array[]): void {
    const docs = updates.map(segment);
    rec.applied = [];
    vi.mocked(Y.encodeStateVector).mockClear();
    rec.deliver!({
        metadata: { fromCache: false },
        docChanges: () => docs.map((data, i) => ({ type: 'added', doc: { id: `s${i}`, data: () => data } })),
    });
}

describe('history listener redundancy checks', () => {
    let reader: Y.Doc;
    let updates: Uint8Array[];

    beforeEach(() => {
        const writer = new Y.Doc();
        updates = [];
        writer.on('update', (u: Uint8Array) => { updates.push(u); });
        for (const c of 'abcdef') writer.getText('t').insert(writer.getText('t').length, c);
        writer.destroy();

        reader = new Y.Doc();
        createHistoryListener({
            db: {}, storage: {}, path: 'docs/a', doc: reader, uid: 'reader',
            maxUpdatesThreshold: 50, isDestroyed: () => false, getEpoch: () => 0,
        } as unknown as SyncContext, null);
    });

    afterEach(() => {
        reader.destroy();
    });

    it('never reads the whole state vector, not even while structs are parked', () => {
        // 'a' is missing: everything after it is parked
        deliver(updates[1], updates[2]);
        expect(reader.store.pendingStructs).not.toBeNull();
        expect(Y.encodeStateVector).not.toHaveBeenCalled();

        // The gap filler is not taken for redundant, and closes the gap
        deliver(updates[0], updates[3]);
        expect(Y.encodeStateVector).not.toHaveBeenCalled();
        expect(reader.store.pendingStructs).toBeNull();
        expect(reader.getText('t').toString()).toBe('abcd');
    });

    it('sees clocks a segment advanced for clients its own metadata does not name', () => {
        // Another client appends to 'a': its segment waits for that 'a',
        // which then integrates both
        const other = new Y.Doc();
        Y.applyUpdate(other, updates[0]);
        const before = Y.encodeStateVector(other);
        other.getText('t').insert(1, '!');
        const reply = Y.encodeStateAsUpdate(other, before);
        other.destroy();

        deliver(reply, updates[0], reply);
        expect(rec.applied).toEqual([FIREBASE_ORIGINS.HISTORY, FIREBASE_ORIGINS.HISTORY]);
        expect(reader.getText('t').toString()).toBe('a!');
    });
});
