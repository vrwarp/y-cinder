// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, configure } from '@testing-library/react';
import * as Y from 'yjs';

const fixtures = vi.hoisted(() => ({ updates: [] as any[], cardRenders: 0 }));

vi.mock('firebase/app', () => ({
    initializeApp: () => ({}),
    getApps: () => [],
    deleteApp: async () => {},
}));
vi.mock('firebase/firestore', () => ({
    getFirestore: () => ({}),
    connectFirestoreEmulator: () => {},
    doc: () => ({}),
    getDoc: async () => ({ exists: () => false }),
    collection: (_db: unknown, path: string) => path,
    getDocs: async (path: string) => ({
        docs: (path.endsWith('/updates') ? fixtures.updates : []).map(u => ({ id: u.id, data: () => u.data })),
    }),
}));
vi.mock('firebase/storage', () => ({
    getStorage: () => ({}),
    connectStorageEmulator: () => {},
    ref: () => ({}),
    getBytes: async () => new ArrayBuffer(0),
}));
vi.mock('firebase/auth', () => ({
    getAuth: () => ({}),
    GoogleAuthProvider: class {},
    signInWithPopup: async () => {},
    signOut: async () => {},
    onAuthStateChanged: () => () => {},
}));

vi.mock('./components/DataCardItem', () => ({
    DataCardItem: () => { fixtures.cardRenders++; return null; },
}));

import App from './App';

const makeUpdate = (clientID: number, map: string, key: string) => {
    const d = new Y.Doc();
    d.clientID = clientID;
    d.getMap(map).set(key, clientID);
    return Y.encodeStateAsUpdate(d);
};

const load = async (updates: any[]) => {
    fixtures.updates = updates;
    render(<App />);
    fireEvent.click(screen.getByRole('button', { name: 'Load Document' }));
    await waitFor(() => expect(screen.getByText(new RegExp(`ID: ${updates[0].id}`))).toBeTruthy());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load Document' })).toBeTruthy());
};

// Role queries are slow on a loaded machine
configure({ asyncUtilTimeout: 15000 });
describe('debugger App', { timeout: 30000 }, () => {
    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
    });

    const filterBox = () => screen.getByPlaceholderText('Filter Client ID...');

    it('does not re-stringify the document states on unrelated renders', async () => {
        await load([{ id: 'u1', data: { update: makeUpdate(1, 'a', 'x') } }]);
        const spy = vi.spyOn(JSON, 'stringify');
        fireEvent.change(filterBox(), { target: { value: 'z' } });
        expect(spy.mock.calls.filter(([v]) => v && typeof v === 'object' && 'a' in v)).toHaveLength(0);
    });

    it('does not re-render data cards whose data is unchanged', async () => {
        await load([
            { id: 'u1', data: { update: makeUpdate(1, 'a', 'x') } },
            { id: 'u2', data: { update: makeUpdate(2, 'a', 'y') } },
        ]);
        fixtures.cardRenders = 0;
        fireEvent.click(screen.getAllByRole('checkbox', { name: /ID: u1/ })[0]);
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'asc' } });
        expect(fixtures.cardRenders).toBe(0);
    });

    it('reports a match when only the key order differs', async () => {
        await load([
            { id: 'u1', data: { update: makeUpdate(1, 'a', 'x') } },
            { id: 'u2', data: { update: makeUpdate(2, 'b', 'y') } },
        ]);
        fireEvent.click(screen.getByRole('button', { name: 'Test Compaction' }));
        await waitFor(() => expect(screen.getByText(/Matches Combined|Mismatch/).textContent).toBe('Matches Combined'));
    });

    it('orders updates created within the same second by nanoseconds', async () => {
        const at = (nanoseconds: number) => ({ seconds: 100, nanoseconds });
        await load([
            { id: 'early', data: { update: makeUpdate(1, 'a', 'x'), createdAt: at(1) } },
            { id: 'late', data: { update: makeUpdate(2, 'a', 'y'), createdAt: at(2) } },
        ]);
        const order = () => screen.getAllByText(/^ID: /).map(e => e.textContent);
        expect(order()).toEqual(['ID: late', 'ID: early']);
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'asc' } });
        expect(order()).toEqual(['ID: early', 'ID: late']);
    });
});
