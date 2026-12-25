/**
 * A GC merge must not put the whole document through Y.mergeUpdates.
 *
 * A fold merges the base snapshot (multi-MB on an aged document) with a
 * few small history segments and rebuilds the result in a temporary Y.Doc.
 * Plain-merging the base first decodes and re-encodes every struct only
 * for the rebuild to decode it again, and keeps that extra copy of the
 * document alive beside the rebuilt one. These tests pin that the base
 * skips the plain merge, and that the outcome is the one the plain merge
 * followed by a rebuild gives.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const merges = vi.hoisted(() => [] as Uint8Array[][]);

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        mergeUpdates: (updates: Uint8Array[]) => {
            merges.push(updates);
            return actual.mergeUpdates(updates);
        },
    };
});

import * as Y from 'yjs';
import { mergeUpdatesCore, mergeUpdatesWithMeta } from '../../src/merge-core';
import { SeededRandom } from './prng';

/** The plain merge followed by a GC rebuild of the merged update. */
function reference(updates: Uint8Array[]): { result: Uint8Array; stateVector: Uint8Array; dsUpdate: Uint8Array } {
    const doc = new Y.Doc({ gc: true });
    Y.applyUpdate(doc, Y.mergeUpdates(updates));
    const result = Y.encodeStateAsUpdate(doc);
    const stateVector = Y.encodeStateVector(doc);
    const dsUpdate = Y.encodeStateAsUpdate(doc, stateVector);
    doc.destroy();
    return { result, stateVector, dsUpdate };
}

/** Concurrent clients editing maps, rows of nested types and formatted text. */
function randomHistory(seed: number, steps: number): Uint8Array[] {
    const random = new SeededRandom(seed);
    const int = (n: number) => Math.floor(random.next() * n);
    const docs = [0, 1, 2].map((i) => {
        const doc = new Y.Doc();
        doc.clientID = 100 + i;
        return doc;
    });
    const updates: Uint8Array[] = [];
    docs.forEach((doc) => doc.on('update', (u: Uint8Array, origin: unknown) => {
        if (origin !== 'remote') updates.push(u);
    }));
    for (let i = 0; i < steps; i++) {
        const doc = docs[int(docs.length)];
        doc.transact(() => {
            const rows = doc.getArray<Y.Map<unknown>>('rows');
            const text = doc.getText('t');
            const kind = int(6);
            if (kind === 0) doc.getMap('m').set(`k${int(8)}`, { i });
            else if (kind === 1 && rows.length > 2) rows.delete(int(rows.length), 1);
            else if (kind <= 2) {
                const row = new Y.Map<unknown>();
                const title = new Y.Text(`row ${i}`);
                title.format(0, 3, { bold: true });
                row.set('title', title);
                rows.insert(int(rows.length + 1), [row]);
            } else if (kind === 3 && text.length > 20) text.delete(int(text.length - 10), 10);
            else if (kind === 4 && rows.length > 0) (rows.get(int(rows.length)).get('title') as Y.Text).insert(0, `${i}`);
            else text.insert(int(text.length + 1), `word${i} `);
        });
        if (int(5) === 0) {
            const from = docs[int(docs.length)];
            const to = docs[int(docs.length)];
            Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
        }
    }
    docs.forEach((doc) => doc.destroy());
    return updates;
}

function contentOf(update: Uint8Array): string {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, update);
    const store = doc.store as unknown as { pendingStructs: unknown; pendingDs: unknown };
    const content = JSON.stringify({
        m: doc.getMap('m').toJSON(),
        rows: doc.getArray('rows').toJSON(),
        t: doc.getText('t').toDelta(),
        pending: [store.pendingStructs === null, store.pendingDs === null],
    });
    doc.destroy();
    return content;
}

beforeEach(() => {
    merges.length = 0;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('GC merge of a base snapshot and its history', () => {
    it('never puts the base through the plain merge', () => {
        const updates = randomHistory(1, 200);
        const base = reference(updates.slice(0, 150)).result;
        const segments = [updates.slice(150, 175), updates.slice(175)].map((u) => Y.mergeUpdates(u));
        merges.length = 0;

        const meta = mergeUpdatesWithMeta([base, ...segments], { gc: true, snapshot: true });
        const core = mergeUpdatesCore([base, ...segments], { gc: true });

        expect(merges.filter((inputs) => inputs.includes(base))).toHaveLength(0);
        expect(core).toEqual(meta.result);
        expect(contentOf(meta.result)).toBe(contentOf(Y.mergeUpdates(updates)));
    });

    it('gives the same snapshot, state vector and fingerprint as a plain merge and rebuild', () => {
        for (let seed = 1; seed <= 6; seed++) {
            const updates = randomHistory(seed, 120);
            const cut = 40 + 5 * seed;
            const base = reference(updates.slice(0, cut)).result;
            const inputs = [base, Y.mergeUpdates(updates.slice(cut, 80)), ...updates.slice(80)];
            const expected = reference(inputs);

            const meta = mergeUpdatesWithMeta(inputs, { gc: true, snapshot: true });

            expect(meta.stateVector).toEqual(expected.stateVector);
            expect(meta.dsUpdate).toEqual(expected.dsUpdate);
            expect(contentOf(meta.result)).toBe(contentOf(expected.result));
            expect(meta.result.byteLength).toBe(expected.result.byteLength);
        }
    });

    it('accepts updates in any order, also when the first one depends on later ones', () => {
        const updates = randomHistory(7, 120);
        const reversed = [...updates].reverse();
        const expected = reference(updates);

        const meta = mergeUpdatesWithMeta(reversed, { gc: true, snapshot: true });

        expect(meta.stateVector).toEqual(expected.stateVector);
        expect(contentOf(meta.result)).toBe(contentOf(expected.result));
    });

    it('still returns the plain merge when dependencies are missing', () => {
        const doc = new Y.Doc();
        doc.clientID = 7;
        const updates: Uint8Array[] = [];
        doc.on('update', (u: Uint8Array) => updates.push(u));
        for (const word of ['aaaa', 'bbbb', 'cccc', 'dddd']) doc.getText('t').insert(doc.getText('t').length, word);
        doc.destroy();
        const gapped = [updates[0], updates[2], updates[3]];

        const meta = mergeUpdatesWithMeta(gapped, { gc: true, snapshot: true });

        expect(meta.result).toEqual(Y.mergeUpdates(gapped));
        expect(Y.decodeStateVector(meta.stateVector)).toEqual(new Map([[7, 4]]));
        expect(mergeUpdatesCore(gapped, { gc: true })).toEqual(Y.mergeUpdates(gapped));
    });

    it('still throws when one of several updates is corrupt', () => {
        const [first, second] = randomHistory(3, 20);
        const garbage = new Uint8Array([255, 255, 255, 255]);
        for (const inputs of [[first, garbage], [garbage, first], [first, second, garbage], [garbage, first, second]]) {
            expect(() => mergeUpdatesWithMeta(inputs, { gc: true })).toThrow();
            expect(() => mergeUpdatesCore(inputs, { gc: true })).toThrow();
        }
    });
});
