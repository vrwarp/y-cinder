// @vitest-environment jsdom
import React from 'react';
import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, configure } from '@testing-library/react';
import * as Y from 'yjs';

const h = vi.hoisted(() => ({
    updates: [] as any[],
    mainError: null as Error | null,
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
    getDoc: async () => {
        if (h.mainError) throw h.mainError;
        return { exists: () => false };
    },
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
import { getBytes } from 'firebase/storage';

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
        h.mainError = null;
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

    it('starts no more downloads after a load has failed', async () => {
        h.updates = Array.from({ length: 20 }, (_, i) => ({ id: `u${i}`, data: { updateStoragePath: `p${i}` } }));
        h.mainError = new Error('read failed');
        const release: Array<() => void> = [];
        vi.mocked(getBytes).mockImplementation(() => new Promise(resolve => {
            release.push(() => resolve(new ArrayBuffer(0)));
        }));
        render(<App />);
        await click('Load Document');
        await screen.findByText('read failed');
        await act(async () => release.forEach(r => r()));
        expect(getBytes).toHaveBeenCalledTimes(8);
    });

    it('leaves corrupted updates out of Select All', async () => {
        h.updates.push({ id: 'bad', data: { update: new Uint8Array([9, 9, 9]) } });
        await load();
        await click('Deselect All');
        await click('Select All');
        const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
        expect(box(/ID: u1/).checked).toBe(true);
        expect(box(/ID: bad/).checked).toBe(false);
    });
});
