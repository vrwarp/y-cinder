// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import * as Y from 'yjs';

const h = vi.hoisted(() => ({
    reads: [] as string[],
    collections: {} as Record<string, any[]>,
    main: null as any,
}));

vi.mock('firebase/app', () => ({
    initializeApp: vi.fn((_c: any, name: string) => ({ name })),
    getApps: vi.fn(() => []),
    deleteApp: vi.fn(async () => {}),
}));
vi.mock('firebase/firestore', () => ({
    getFirestore: vi.fn(() => ({})),
    connectFirestoreEmulator: vi.fn(),
    doc: (_db: any, path: string) => path,
    collection: (_db: any, path: string) => path,
    getDoc: vi.fn(async (path: string) => {
        h.reads.push(path);
        await new Promise(r => setTimeout(r, 20));
        return { exists: () => h.main !== null, data: () => ({ ...h.main }) };
    }),
    getDocs: vi.fn(async (path: string) => {
        h.reads.push(path);
        await new Promise(r => setTimeout(r, 20));
        const docs = h.collections[path] || [];
        return { docs: docs.map(d => ({ id: d.id, data: () => ({ ...d.data }) })) };
    }),
}));
vi.mock('firebase/auth', () => ({
    getAuth: vi.fn(() => ({})),
    GoogleAuthProvider: class {},
    signInWithPopup: vi.fn(),
    signOut: vi.fn(),
    onAuthStateChanged: vi.fn(() => () => {}),
}));
vi.mock('firebase/storage', () => ({
    getStorage: vi.fn(() => ({})),
    connectStorageEmulator: vi.fn(),
    ref: (_s: any, path: string) => path,
    getBytes: vi.fn(),
}));
vi.mock('./utils/compaction-utils', () => ({ computeCompactedState: vi.fn() }));
vi.mock('./utils/yjs-utils', async (importOriginal) => {
    const actual: any = await importOriginal();
    return { ...actual, extractYDocState: vi.fn(actual.extractYDocState) };
});

import App from './App';
import { extractYDocState } from './utils/yjs-utils';

const update = (key: string) => {
    const d = new Y.Doc();
    d.getMap('m').set(key, 1);
    return Y.encodeStateAsUpdate(d);
};

const load = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Load Document' }));
    await screen.findByRole('button', { name: 'Load Document' });
};

beforeEach(() => {
    vi.clearAllMocks();
    h.reads = [];
    h.main = { content: update('base') };
    h.collections = {
        'test/doc1/updates': [{ id: 'u1', data: { update: update('u') } }],
        'test/doc1/history': [{ id: 'h1', data: { segment: update('h') } }],
    };
});
afterEach(cleanup);

describe('debugger App data loading', () => {
    it('reads updates, then history, then the main document', async () => {
        render(<App />);
        await load();
        await waitFor(() => expect(h.reads).toHaveLength(3));
        expect(h.reads).toEqual(['test/doc1/updates', 'test/doc1/history', 'test/doc1']);
    });

    it('merges the combined document once per load', async () => {
        render(<App />);
        await load();
        await screen.findByText('ID: u1');
        expect(extractYDocState).toHaveBeenCalledTimes(1);
    });
});
