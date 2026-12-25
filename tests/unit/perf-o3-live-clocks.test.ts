/**
 * The update listener judges redundancy against the document's live clocks.
 *
 * It used to keep a private copy of the state vector, folded forward from
 * the updates it applied itself. That copy
 * - missed whatever reached the doc another way (a fold, local
 *   persistence, a second provider on the same doc), so a storage-backed
 *   update the doc already held was downloaded and decoded again;
 * - was rebuilt in O(clients) for every delivered document, own echoes
 *   included, for as long as any struct was parked;
 * - was refreshed for an own echo by parsing the whole update again when it
 *   carries no clock metadata (more than 50 clients).
 *
 * Firestore and Storage are faked at the SDK boundary.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const rec = vi.hoisted(() => ({
    deliver: null as ((snapshot: unknown) => void) | null,
    blobs: new Map<string, Uint8Array>(),
    downloads: [] as string[],
}));

vi.mock('yjs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('yjs')>();
    return {
        ...actual,
        encodeStateVector: vi.fn(actual.encodeStateVector),
        parseUpdateMeta: vi.fn(actual.parseUpdateMeta),
    };
});

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        collection: vi.fn(() => ({})),
        query: vi.fn(() => ({})),
        orderBy: vi.fn(() => ({})),
        startAfter: vi.fn(() => ({})),
        onSnapshot: vi.fn((_q: unknown, next: (s: unknown) => void) => {
            rec.deliver = next;
            return () => undefined;
        }),
    };
});

vi.mock('@firebase/storage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/storage')>();
    return {
        ...actual,
        ref: vi.fn((_s: unknown, path: string) => ({ path })),
        getBytes: vi.fn(async (r: { path: string }) => {
            rec.downloads.push(r.path);
            return rec.blobs.get(r.path)!.slice().buffer;
        }),
    };
});

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { createUpdateListener, type SyncContext } from '../../src/sync';
import { aggregateClockEnds, extractClockEnds } from '../../src/update-metadata';

const UID = 'me';
let nextId = 0;

/** Delivers update documents the way one onSnapshot callback does. */
function deliver(...docs: Record<string, unknown>[]): void {
    rec.deliver!({
        size: docs.length,
        docChanges: () => docs.map(data => ({
            type: 'added',
            doc: { id: `doc-${nextId++}`, ref: {}, metadata: { hasPendingWrites: false }, data: () => data },
        })),
    });
}

const inline = (update: Uint8Array, createdBy = 'peer') => ({
    update: Bytes.fromUint8Array(update), createdBy, ...aggregateClockEnds(extractClockEnds(update)),
});

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function attach(doc: Y.Doc): void {
    createUpdateListener({
        db: {}, storage: {}, path: 'docs/a', doc, uid: UID, maxUpdatesThreshold: 1000, isDestroyed: () => false,
    } as unknown as SyncContext);
}

/** One update per insert, all by the same client. */
function typed(chars: string): Uint8Array[] {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    for (const c of chars) doc.getText('t').insert(doc.getText('t').length, c);
    return updates;
}

beforeEach(() => {
    rec.deliver = null;
    rec.blobs.clear();
    rec.downloads = [];
});

describe('update listener redundancy checks', () => {
    it('does not download a storage-backed update the doc got another way', async () => {
        const doc = new Y.Doc();
        attach(doc);

        const [u1, u2] = typed('ab');
        rec.blobs.set('big-1', u1);
        rec.blobs.set('big-2', u2);
        // E.g. a WebRTC provider on the same doc delivers u1 first
        Y.applyUpdate(doc, u1, 'another-provider');

        const pointer = (path: string, u: Uint8Array) => ({
            updateStoragePath: path, createdBy: 'peer', ...aggregateClockEnds(extractClockEnds(u)),
        });
        deliver(pointer('big-1', u1), pointer('big-2', u2));
        await settle();

        expect(rec.downloads).toEqual(['big-2']);
        expect(doc.getText('t').toString()).toBe('ab');
    });

    it('still downloads a held update that is flagged as carrying deletions', async () => {
        const doc = new Y.Doc();
        attach(doc);
        const [u1] = typed('a');
        rec.blobs.set('big-1', u1);
        Y.applyUpdate(doc, u1, 'another-provider');

        deliver({
            updateStoragePath: 'big-1', createdBy: 'peer', hasDeletions: true, ...aggregateClockEnds(extractClockEnds(u1)),
        });
        await settle();

        expect(rec.downloads).toEqual(['big-1']);
    });

    it('never rebuilds the state vector per delivered update while structs are parked', () => {
        const doc = new Y.Doc();
        attach(doc);
        const updates = typed('abcdef');

        vi.mocked(Y.encodeStateVector).mockClear();
        // 'a' is missing: everything after it is parked
        for (const u of updates.slice(1)) deliver(inline(u));
        deliver(inline(typed('x')[0], UID));
        expect(doc.store.pendingStructs).not.toBeNull();
        expect(Y.encodeStateVector).not.toHaveBeenCalled();

        // The gap filler is not taken for redundant, and closes the gap
        deliver(inline(updates[0]));
        expect(doc.store.pendingStructs).toBeNull();
        expect(doc.getText('t').toString()).toBe('abcdef');
    });

    it('does not parse an own echo that carries no clock metadata', () => {
        const doc = new Y.Doc();
        doc.getText('t').insert(0, 'mine');
        attach(doc);
        const echo = { update: Bytes.fromUint8Array(Y.encodeStateAsUpdate(doc)), createdBy: UID };

        vi.mocked(Y.parseUpdateMeta).mockClear();
        deliver(echo);

        expect(Y.parseUpdateMeta).not.toHaveBeenCalled();
        expect(doc.getText('t').toString()).toBe('mine');
    });
});
