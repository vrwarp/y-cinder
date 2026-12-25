/**
 * A HistoryCursor resumes the history listener exactly where the segment's
 * document snapshot would: with the real SDK (offline), both build the
 * same query target, so neither the results nor the index change.
 */
import { describe, it, expect, vi } from 'vitest';
import * as Y from 'yjs';

const captured = vi.hoisted(() => ({ queries: [] as any[] }));

vi.mock('@firebase/firestore', async (importOriginal: () => Promise<any>) => ({
    ...await importOriginal(),
    onSnapshot: vi.fn((q: any) => { captured.queries.push(q); return () => undefined; }),
}));

import { initializeApp, deleteApp } from '@firebase/app';
import {
    Bytes, collection, disableNetwork, doc, getDocsFromCache, getFirestore, queryEqual, setDoc, terminate, Timestamp,
} from '@firebase/firestore';
import { createHistoryListener, historyCursor, SyncContext } from '../../src/sync';
import { FIRESTORE_PATHS } from '../../src/types';

describe('history cursor query', () => {
    it('is the query a document snapshot cursor builds', async () => {
        const app = initializeApp({ projectId: 'demo-test-project' }, 'perf-o10-history-cursor-query');
        const db = getFirestore(app);
        try {
            await disableNetwork(db);
            const history = collection(db, 'docs/cursor', FIRESTORE_PATHS.HISTORY);
            const startTime = new Timestamp(1_700_000_000, 123_456_000);
            void setDoc(doc(history, 'segment-a'), { startTime, segment: Bytes.fromUint8Array(new Uint8Array(1000)) });
            void setDoc(doc(history, 'segment-b'), { startTime, segment: Bytes.fromUint8Array(new Uint8Array(1000)) });
            const [a, b] = (await getDocsFromCache(history)).docs;
            expect(historyCursor(b)).toEqual({ startTime, id: 'segment-b' });

            const ctx = { db, path: 'docs/cursor', doc: new Y.Doc(), uid: 'me', isDestroyed: () => false } as unknown as SyncContext;
            createHistoryListener(ctx, b);
            createHistoryListener(ctx, historyCursor(b));
            createHistoryListener(ctx, historyCursor(a));
            const [fromSnapshot, fromCursor, fromOther] = captured.queries;
            expect(queryEqual(fromSnapshot, fromCursor)).toBe(true);
            // Same start time, other segment: the id is part of the position
            expect(queryEqual(fromSnapshot, fromOther)).toBe(false);
        } finally {
            await terminate(db);
            await deleteApp(app);
        }
    });
});
