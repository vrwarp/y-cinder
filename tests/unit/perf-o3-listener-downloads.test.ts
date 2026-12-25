/**
 * Resource use of the update listener's storage-backed downloads.
 *
 * Every blob behind a pointer document exceeds INLINE_UPDATE_LIMIT, and a
 * tab resuming after hours offline receives all the pointers written
 * meanwhile in one delivery. Firestore and Storage are faked at the SDK
 * boundary; downloads are held open and settled by the tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

interface Download { path: string; succeed: (bytes: Uint8Array) => void; fail: (code: string) => void }

const rec = vi.hoisted(() => ({
    deliver: null as ((snapshot: unknown) => void) | null,
    /** Downloads started and not settled yet, oldest first */
    open: [] as Download[],
    /** Every path ever requested */
    started: [] as string[],
}));

vi.mock('@firebase/firestore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@firebase/firestore')>();
    return {
        ...actual,
        collection: vi.fn(() => ({})),
        query: vi.fn(() => ({})),
        orderBy: vi.fn(() => ({})),
        startAfter: vi.fn(() => ({})),
        getDocFromServer: vi.fn(async () => ({ exists: () => true })),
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
        getBytes: vi.fn((r: { path: string }) => new Promise((resolve, reject) => {
            rec.started.push(r.path);
            const entry: Download = {
                path: r.path,
                succeed: bytes => { rec.open.splice(rec.open.indexOf(entry), 1); resolve(bytes.slice().buffer); },
                fail: code => {
                    rec.open.splice(rec.open.indexOf(entry), 1);
                    reject(Object.assign(new Error(code), { code }));
                },
            };
            rec.open.push(entry);
        })),
    };
});

import * as Y from 'yjs';
import { Bytes } from '@firebase/firestore';
import { createUpdateListener, type SyncContext } from '../../src/sync';
import { aggregateClockEnds, extractClockEnds } from '../../src/update-metadata';

let nextId = 0;

/** Delivers update documents the way one onSnapshot callback does. */
function deliver(docs: Record<string, unknown>[]): void {
    rec.deliver!({
        size: docs.length,
        docChanges: () => docs.map(data => ({
            type: 'added',
            doc: { id: `doc-${nextId++}`, ref: {}, metadata: { hasPendingWrites: false }, data: () => data },
        })),
    });
}

const pointer = (path: string, u: Uint8Array) => ({
    updateStoragePath: path, createdBy: 'peer', ...aggregateClockEnds(extractClockEnds(u)),
});

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function attach(doc: Y.Doc, corrupted: string[] = []): () => void {
    return createUpdateListener({
        db: {}, storage: {}, path: 'docs/a', doc, uid: 'me', maxUpdatesThreshold: 1000, isDestroyed: () => false,
        onCorruptedDocument: (id: string) => corrupted.push(id),
    } as unknown as SyncContext);
}

/** One update per word, all by the same client, each depending on the last. */
function typed(words: string[]): Uint8Array[] {
    const doc = new Y.Doc();
    const updates: Uint8Array[] = [];
    doc.on('update', (u: Uint8Array) => updates.push(u));
    for (const w of words) doc.getText('t').insert(doc.getText('t').length, w);
    return updates;
}

beforeEach(() => {
    rec.deliver = null;
    rec.open = [];
    rec.started = [];
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('update listener storage-backed downloads', () => {
    it('does not keep the inline updates of a delivery alive while its blob downloads', async () => {
        setFlagsFromString('--expose_gc');
        const gc = runInNewContext('gc') as () => void;
        const doc = new Y.Doc();
        attach(doc);

        const [big] = typed(['big']);
        const inlineRef = (() => {
            const [u] = typed(['small']);
            const data = { update: Bytes.fromUint8Array(u), createdBy: 'other', ...aggregateClockEnds(extractClockEnds(u)) };
            deliver([pointer('big', big), data]);
            return new WeakRef(data);
        })();
        expect(doc.getText('t').toString()).toBe('small');

        await new Promise(resolve => setTimeout(resolve, 0));
        gc();

        expect(rec.open.map(d => d.path)).toEqual(['big']);
        expect(inlineRef.deref()).toBeUndefined();
        // The download itself still lands
        rec.open[0].succeed(big);
        await flush();
        expect(doc.getText('t').toString()).toContain('big');
    });
});
