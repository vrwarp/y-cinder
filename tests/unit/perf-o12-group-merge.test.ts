/**
 * The debounced save merges its whole buffer. Y.mergeUpdates re-sorts one
 * decoder per input for every struct it writes, so handing it thousands of
 * keystroke-sized updates at once is quadratic on the main thread. The
 * buffer is therefore merged in bounded groups, without changing the
 * resulting update.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ inputs: [] as Uint8Array[][] }));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        mergeUpdates: (updates: Uint8Array[]) => {
            calls.inputs.push(updates);
            return actual.mergeUpdates(updates);
        },
    };
});

import * as Y from 'yjs';
import { mergeBufferedUpdates, UPDATE_MERGE_GROUP } from '../../src/update-buffer';

/** One update per edit: typing, cursor jumps, deletions and map writes. */
function editSession(edits: number): { doc: Y.Doc; updates: Uint8Array[] } {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    const text = doc.getText('t');
    const map = doc.getMap('m');
    let pos = 0;
    for (let i = 0; i < edits; i++) {
        if (i % 97 === 96) pos = (i * 31) % (text.length + 1);
        if (i % 11 === 10) map.set(`k${i % 5}`, i);
        else if (i % 7 === 6 && pos > 0) text.delete(--pos, 1);
        else text.insert(pos++, String.fromCharCode(97 + (i % 26)));
    }
    return { doc, updates };
}

describe('mergeBufferedUpdates', () => {
    beforeEach(() => {
        calls.inputs.length = 0;
    });

    it.each([2, UPDATE_MERGE_GROUP, UPDATE_MERGE_GROUP + 1, UPDATE_MERGE_GROUP + 2, 5 * UPDATE_MERGE_GROUP])(
        'merges %i updates into the update a single merge yields', (edits) => {
            const { doc, updates } = editSession(edits);
            const expected = Y.mergeUpdates(updates);
            const before = updates.slice();

            const merged = mergeBufferedUpdates(updates);

            expect(Buffer.from(merged).equals(Buffer.from(expected))).toBe(true);
            expect(updates).toEqual(before);
            const rebuilt = new Y.Doc();
            Y.applyUpdate(rebuilt, merged);
            expect(rebuilt.getText('t').toString()).toBe(doc.getText('t').toString());
            expect(rebuilt.getMap('m').toJSON()).toEqual(doc.getMap('m').toJSON());
        });

    it('never merges more than one group per call', () => {
        const { updates } = editSession(20_000);
        mergeBufferedUpdates(updates);

        expect(Math.max(...calls.inputs.map(i => i.length))).toBeLessThanOrEqual(UPDATE_MERGE_GROUP);
        // One pass over the updates, one over the groups
        const merged = calls.inputs.reduce((sum, i) => sum + i.length, 0);
        expect(merged).toBeLessThan(updates.length * 1.05);
    }, 60_000);

    it('decodes a large failed batch at the front only once', () => {
        const { updates } = editSession(2000);
        const failedBatch = Y.mergeUpdates(updates.slice(0, 1000));
        calls.inputs.length = 0;

        mergeBufferedUpdates([failedBatch, ...updates.slice(1000)]);

        expect(calls.inputs.filter(i => i.includes(failedBatch))).toHaveLength(1);
    });

    it('returns a lone update as is, without decoding it', () => {
        const update = new Uint8Array([1, 2, 3]);
        expect(mergeBufferedUpdates([update])).toBe(update);
        expect(calls.inputs).toHaveLength(0);
    });

    it('keeps updates whose groups leave clock gaps', () => {
        const { doc, updates } = editSession(1000);
        // Interleave two halves so that every group has gaps
        const shuffled: Uint8Array[] = [];
        for (let i = 0; i < 500; i++) shuffled.push(updates[i], updates[999 - i]);

        const rebuilt = new Y.Doc();
        Y.applyUpdate(rebuilt, mergeBufferedUpdates(shuffled));
        expect(rebuilt.getText('t').toString()).toBe(doc.getText('t').toString());
        expect((rebuilt.store as any).pendingStructs).toBeNull();
    });
});
