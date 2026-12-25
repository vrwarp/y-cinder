/**
 * Performance regression: while structs are parked, `rebaseIfPending` runs
 * once per applied item, so it must not encode, sort and decode the whole
 * state vector (one entry per client the document ever had) each time.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls = vi.hoisted(() => ({ encodeStateVector: 0, decodeStateVector: 0 }));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        encodeStateVector: (doc: any) => {
            calls.encodeStateVector++;
            return actual.encodeStateVector(doc);
        },
        decodeStateVector: (sv: Uint8Array) => {
            calls.decodeStateVector++;
            return actual.decodeStateVector(sv);
        },
    };
});

import * as Y from 'yjs';
import { rebaseIfPending, refreshLocalClocks } from '../../src/sync-helpers';

const CLIENTS = 200;

/** A doc with many clients and one update parked behind a gap. */
const docWithParkedStructs = () => {
    const doc = new Y.Doc();
    for (let i = 1; i <= CLIENTS; i++) {
        const src = new Y.Doc();
        src.clientID = i;
        src.getMap('m').set(`k${i}`, i);
        Y.applyUpdate(doc, Y.encodeStateAsUpdate(src));
    }
    const late = new Y.Doc();
    late.clientID = 9000;
    const updates: Uint8Array[] = [];
    late.on('update', (u: Uint8Array) => updates.push(u));
    late.getText('t').insert(0, 'hello');
    late.getText('t').insert(5, ' world');
    Y.applyUpdate(doc, updates[1]); // [5,11) without [0,5)
    expect(doc.store.pendingStructs).not.toBeNull();
    return { doc, gapFiller: updates[0] };
};

const realStateVector = (doc: Y.Doc) => {
    const sv = new Map<number, number>();
    for (const client of doc.store.clients.keys()) sv.set(client, Y.getState(doc.store, client));
    return sv;
};

beforeEach(() => {
    calls.encodeStateVector = 0;
    calls.decodeStateVector = 0;
});

describe('rebaseIfPending cost', () => {
    it('never round-trips the state vector while items keep arriving behind a gap', () => {
        const { doc } = docWithParkedStructs();
        const cache = realStateVector(doc);
        const peer = new Y.Doc();
        peer.clientID = 7777;
        const updates: Uint8Array[] = [];
        peer.on('update', (u: Uint8Array) => updates.push(u));
        for (let i = 0; i < 50; i++) peer.getMap('p').set('k', i);
        calls.encodeStateVector = 0;
        calls.decodeStateVector = 0;

        updates.forEach((update, i) => {
            Y.applyUpdate(doc, update);
            refreshLocalClocks({ type: 'update', data: { clientIDs: [7777], clientClocks: [i + 1] } }, doc, cache);
            rebaseIfPending(doc, cache);
        });

        expect(calls).toEqual({ encodeStateVector: 0, decodeStateVector: 0 });
        expect(new Map(cache)).toEqual(realStateVector(doc));
        expect(cache.get(7777)).toBe(50);
    });

    it('drops inflated and unknown clients and raises stale ones', () => {
        const { doc, gapFiller } = docWithParkedStructs();
        const cache = realStateVector(doc);
        cache.set(9000, 11); // claimed by the parked range
        cache.set(123456, 3); // not in the document at all
        cache.set(1, 0); // stale

        rebaseIfPending(doc, cache);

        expect(new Map(cache)).toEqual(realStateVector(doc));
        expect(cache.has(9000)).toBe(false);
        expect(cache.has(123456)).toBe(false);
        expect(cache.get(1)).toBe(1);

        Y.applyUpdate(doc, gapFiller);
        expect(doc.getText('t').toString()).toBe('hello world');
    });
});
