/**
 * The squash's deletion check needs only the delete-set of each pending
 * update and segment. Their structs are provably held already, so they must
 * not be materialized: a decoded segment takes some 25 times its size.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const decoded = vi.hoisted(() => ({ structs: 0, calls: 0, diffs: 0 }));
vi.mock('yjs', async (original: () => Promise<any>) => {
    const actual = await original();
    return {
        ...actual,
        diffUpdate: (update: Uint8Array, sv: Uint8Array) => {
            decoded.diffs++;
            return actual.diffUpdate(update, sv);
        },
        decodeUpdate: (update: Uint8Array) => {
            const result = actual.decodeUpdate(update);
            decoded.calls++;
            decoded.structs += result.structs.length;
            return result;
        },
    };
});
vi.mock('@firebase/firestore', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).firestoreFake(await original()));
vi.mock('@firebase/storage', async (original: () => Promise<any>) =>
    (await import('./perf-o13-firebase-fake')).storageFake(await original()));

import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';
import { Bytes } from '@firebase/firestore';
import { squashDocument } from '../../src/squash';
import { localCoversDeletions } from '../../src/squash-policy';
import { MAIN, seedSnapshot, server, squashContext } from './perf-o13-firebase-fake';

/** Overwrites map keys: every write adds a struct and deletes one. */
function churn(doc: Y.Doc, writes: number): Uint8Array {
    const before = Y.encodeStateVector(doc);
    for (let i = 0; i < writes; i++) doc.getMap('m').set(`k${i % 5}`, `value ${i}`);
    return Y.encodeStateAsUpdate(doc, before);
}

describe('squash deletion coverage', () => {
    const toUint8Array = Bytes.prototype.toUint8Array;
    let copies: number;

    beforeEach(() => {
        server.reset();
        copies = 0;
        Bytes.prototype.toUint8Array = function (this: Bytes) {
            copies++;
            return toUint8Array.call(this);
        };
        decoded.structs = decoded.calls = decoded.diffs = 0;
    });
    afterEach(() => { Bytes.prototype.toUint8Array = toUint8Array; });

    it('reads a delete-set without materializing the structs before it', () => {
        const doc = new Y.Doc();
        const blob = churn(doc, 500);

        expect(localCoversDeletions(doc, blob)).toBe(true);
        expect(decoded).toEqual({ calls: 0, structs: 0, diffs: 0 });
    });

    it('still sees a deletion the local document lacks', () => {
        const local = new Y.Doc();
        Y.applyUpdate(local, churn(new Y.Doc(), 500));
        const remote = new Y.Doc();
        Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
        remote.getMap('m').delete('k3');

        expect(localCoversDeletions(local, Y.encodeStateAsUpdate(remote))).toBe(false);
        expect(localCoversDeletions(remote, Y.encodeStateAsUpdate(remote))).toBe(true);
    });

    it('checks a segment that deletes something and skips one that does not', async () => {
        const live = new Y.Doc();
        live.getMap('m').set('k0', 0);
        seedSnapshot(live, 3, Bytes.fromUint8Array);
        const segment = (blob: Uint8Array, hasDeletions: boolean) => ({
            segment: Bytes.fromUint8Array(blob),
            stateVector: toBase64(Y.encodeStateVector(live)),
            hasDeletions,
        });
        server.docs.set(`${MAIN}/history/h1`, segment(churn(live, 500), true));
        const other = new Y.Doc();
        for (let i = 0; i < 500; i++) other.getMap('new').set(`n${i}`, i);
        const insertsOnly = Y.encodeStateAsUpdate(other);
        live.getMap('new'); // squash refuses roots the client never typed
        Y.applyUpdate(live, insertsOnly);
        server.docs.set(`${MAIN}/history/h2`, segment(insertsOnly, false));

        expect(await squashDocument(squashContext(live))).toEqual({ success: true, epoch: 1 });

        // The fingerprint and the first segment
        expect(copies).toBe(2);
        expect(decoded).toEqual({ calls: 0, structs: 0, diffs: 0 });
    });
});
