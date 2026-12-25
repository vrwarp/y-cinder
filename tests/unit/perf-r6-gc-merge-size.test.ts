/**
 * A GC merge never stores a snapshot larger than the plain merge.
 *
 * Rebuilding a document splits every run somebody typed into, so without
 * deletions to collect the rebuilt update is the larger one. Every later
 * download pays for that, so the plain merge must win then, also when the
 * inputs are many small updates that add up to more than either.
 */
import { describe, it, expect } from 'vitest';
import * as Y from 'yjs';
import { mergeUpdatesCore, mergeUpdatesWithMeta } from '../../src/merge-core';

/** A pasted text and one update per insertion into the middle of it. */
function typedIntoPaste(insertions: number): { doc: Y.Doc; updates: Uint8Array[] } {
    const paste = new Y.Doc();
    paste.clientID = 1_000_000_001;
    paste.getText('t').insert(0, 'lorem ipsum '.repeat(100));

    const updates = [Y.encodeStateAsUpdate(paste)];
    const doc = new Y.Doc();
    doc.clientID = 2_000_000_002;
    Y.applyUpdate(doc, updates[0]);
    doc.on('update', (update: Uint8Array) => { updates.push(update); });
    for (let i = 0; i < insertions; i++) {
        doc.getText('t').insert(5 + i * 13, 'x');
    }
    return { doc, updates };
}

describe('size of a GC merge', () => {
    it('keeps the plain merge when rebuilding only splits runs', () => {
        const { doc, updates } = typedIntoPaste(60);
        const plain = Y.mergeUpdates(updates);
        const rebuilt = Y.encodeStateAsUpdate(doc);
        // The case at hand: larger than the merge, smaller than the inputs
        const inputBytes = updates.reduce((sum, update) => sum + update.byteLength, 0);
        expect(rebuilt.byteLength).toBeGreaterThan(plain.byteLength * 1.1);
        expect(rebuilt.byteLength).toBeLessThan(inputBytes);

        expect(mergeUpdatesCore(updates, { gc: true })).toEqual(plain);
        const meta = mergeUpdatesWithMeta(updates, { gc: true, snapshot: true });
        expect(meta.result).toEqual(plain);
        expect(meta.stateVector).toEqual(Y.encodeStateVector(doc));
    });

    it('prefers the rebuilt document once it drops deleted content', () => {
        const { doc, updates } = typedIntoPaste(5);
        doc.getText('t').delete(200, 900);

        const merged = mergeUpdatesCore(updates, { gc: true });
        expect(merged.byteLength).toBeLessThan(Y.mergeUpdates(updates).byteLength / 2);
        const reloaded = new Y.Doc();
        Y.applyUpdate(reloaded, merged);
        expect(reloaded.getText('t').toString()).toBe(doc.getText('t').toString());
    });
});
