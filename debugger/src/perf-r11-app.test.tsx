// @vitest-environment jsdom
import React from 'react';
import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, configure } from '@testing-library/react';
import * as Y from 'yjs';

const h = vi.hoisted(() => ({
    updates: [] as any[],
    compacted: [] as WeakRef<object>[],
}));

vi.mock('firebase/app', () => ({
    initializeApp: () => ({}),
    getApps: () => [],
    deleteApp: async () => {},
}));
vi.mock('firebase/firestore', () => ({
    getFirestore: () => ({}),
    connectFirestoreEmulator: () => {},
    doc: () => ({}),
    collection: (_db: unknown, path: string) => path,
    getDoc: async () => ({ exists: () => false }),
    getDocs: async (path: string) => ({
        docs: (path.endsWith('/updates') ? h.updates : []).map(u => ({ id: u.id, data: () => ({ ...u.data }) })),
    }),
}));
vi.mock('firebase/storage', () => ({
    getStorage: () => ({}),
    connectStorageEmulator: () => {},
    ref: () => ({}),
    getBytes: vi.fn(),
}));
vi.mock('firebase/auth', () => ({
    getAuth: () => ({}),
    GoogleAuthProvider: class {},
    signInWithPopup: async () => {},
    signOut: async () => {},
    onAuthStateChanged: () => () => {},
}));
// Not a vi.fn: its recorded results would keep every state alive
vi.mock('./utils/compaction-utils', () => ({
    computeCompactedState: async () => {
        const state = { compacted: true };
        h.compacted.push(new WeakRef(state));
        return state;
    },
}));

import App from './App';

const update = () => {
    const d = new Y.Doc();
    d.getMap('m').set('k', 1);
    return Y.encodeStateAsUpdate(d);
};

const click = (name: string) => act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
});

const load = async () => {
    render(<App />);
    await click('Load Document');
    await screen.findByText(/ID: u1/);
};

configure({ asyncUtilTimeout: 15000 });

describe('debugger App', { timeout: 30000 }, () => {
    beforeEach(() => {
        h.compacted = [];
        h.updates = [{ id: 'u1', data: { update: update() } }];
    });
    afterEach(cleanup);

    it('releases a compaction result once its source data changes', async () => {
        v8.setFlagsFromString('--expose-gc');
        const gc = vm.runInNewContext('gc');
        await load();
        await click('Test Compaction');
        expect(screen.getByText('Mismatch')).toBeTruthy();

        // Two changes, so neither of React's two render buffers holds the result
        await click('Deselect All');
        await click('Select All');
        expect(screen.queryByText('Mismatch')).toBeNull();
        await new Promise(r => setTimeout(r, 0));
        gc();
        expect(h.compacted[0].deref()).toBeUndefined();
    });
});
