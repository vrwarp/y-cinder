/**
 * Performance regression: `localCoversSnapshot` and `foldTailMayCatchUp`
 * run up to three times per fold on every client. They compare clocks, so
 * they must not encode, sort and decode the local state vector (one entry
 * per client the document ever had) to do it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { toBase64 } from 'lib0/buffer';

const calls = vi.hoisted(() => ({ encodeStateVector: 0 }));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        encodeStateVector: (doc: any) => {
            calls.encodeStateVector++;
            return actual.encodeStateVector(doc);
        },
    };
});

import * as Y from 'yjs';
import { foldTailMayCatchUp, localCoversSnapshot } from '../../src/sync-helpers';
import { writeStateVector } from '../../src/utils';

const sv = (entries: [number, number][]) => toBase64(writeStateVector(new Map(entries)));

/** A doc holding `clock` single-unit structs from each listed client. */
const docAt = (clocks: [number, number][]) => {
    const doc = new Y.Doc();
    for (const [client, clock] of clocks) {
        const src = new Y.Doc();
        src.clientID = client;
        for (let i = 0; i < clock; i++) src.getMap('m').set(`${client}:${i}`, i);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(src));
    }
    return doc;
};

beforeEach(() => {
    calls.encodeStateVector = 0;
});

describe('snapshot coverage checks read clocks from the struct store', () => {
    it('localCoversSnapshot judges coverage without encoding the local state vector', () => {
        const doc = docAt([[1, 3], [2, 5]]);
        calls.encodeStateVector = 0;

        expect(localCoversSnapshot({ stateVector: sv([[1, 3], [2, 5]]) }, doc)).toBe(true);
        expect(localCoversSnapshot({ stateVector: sv([[2, 4]]) }, doc)).toBe(true);
        expect(localCoversSnapshot({ stateVector: sv([[1, 4], [2, 5]]) }, doc)).toBe(false);
        expect(localCoversSnapshot({ stateVector: sv([[3, 1]]) }, doc)).toBe(false);
        expect(calls.encodeStateVector).toBe(0);
    });

    it('foldTailMayCatchUp judges the tail without encoding the local state vector', () => {
        const doc = docAt([[1, 3], [2, 5]]);
        const main = (baseClocks: [number, number][]) => ({
            stateVector: sv([[1, 3], [2, 9], [3, 2]]),
            version: 4,
            foldTailVersion: 4,
            foldTailStoragePath: 'tail.bin',
            foldTailBaseClocks: sv(baseClocks),
        });
        calls.encodeStateVector = 0;

        // Behind on 2 (from 5) and on 3 (new to the fold: listed at 0)
        expect(foldTailMayCatchUp(main([[2, 5], [3, 0]]), doc)).toBe(true);
        expect(foldTailMayCatchUp(main([[2, 6], [3, 0]]), doc)).toBe(false);
        expect(foldTailMayCatchUp(main([[2, 5]]), doc)).toBe(false);
        expect(calls.encodeStateVector).toBe(0);
    });
});
