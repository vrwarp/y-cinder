// @vitest-environment jsdom
import React, { Profiler } from 'react';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act, configure } from '@testing-library/react';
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
import { deleteApp } from 'firebase/app';
import { getBytes } from 'firebase/storage';
import { computeCompactedState } from './utils/compaction-utils';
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

// Role queries are slow on a loaded machine
configure({ asyncUtilTimeout: 15000 });
describe('debugger App data loading', { timeout: 30000 }, () => {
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

    it('downloads offloaded updates with bounded concurrency, without holding back other reads', async () => {
        h.collections['test/doc1/updates'] = Array.from({ length: 20 }, (_, i) =>
            ({ id: `u${i}`, data: { updateStoragePath: `p${i}` } }));
        const release: Array<() => void> = [];
        (getBytes as any).mockImplementation(() => new Promise(resolve => {
            release.push(() => resolve(update('x').slice().buffer));
        }));
        render(<App />);
        fireEvent.click(screen.getByRole('button', { name: 'Load Document' }));

        // Downloads are still pending, yet history and main have been read
        await waitFor(() => expect(h.reads).toHaveLength(3));
        expect(release).toHaveLength(8);
        for (let done = 0; done < 20; done++) {
            await waitFor(() => expect(release.length).toBeGreaterThan(done));
            release[done]();
        }
        await screen.findByText('ID: u19');
        expect(getBytes).toHaveBeenCalledTimes(20);
        expect(screen.queryByText(/Corrupted Documents/)).toBeNull();
    });

    it('drops a compaction result that finishes after the selection changed', async () => {
        let finish!: (v: any) => void;
        (computeCompactedState as any).mockImplementation(() => new Promise(r => { finish = r; }));
        render(<App />);
        await load();
        await screen.findByText('ID: u1');
        fireEvent.click(screen.getByRole('button', { name: 'Test Compaction' }));
        fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
        await act(async () => finish({ stale: true }));
        expect(screen.queryByText('Mismatch')).toBeNull();
    });

    it('renders once per selection change', async () => {
        let commits = 0;
        render(<Profiler id="app" onRender={() => { commits++; }}><App /></Profiler>);
        await load();
        await screen.findByText('ID: u1');
        commits = 0;
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
        });
        expect(commits).toBe(1);
    });

    it('deletes its Firebase app on unmount', () => {
        const { unmount } = render(<App />);
        expect(deleteApp).not.toHaveBeenCalled();
        unmount();
        expect(deleteApp).toHaveBeenCalledTimes(1);
    });

    it('applies history and updates oldest first, not in document ID order', async () => {
        const applied: string[] = [];
        const blob = (id: string, seconds: number) => ({
            time: { seconds, nanoseconds: 0 },
            bytes: { toUint8Array: () => { applied.push(id); return update(id); } },
        });
        const [a, b, c, d] = [blob('a', 2), blob('b', 1), blob('c', 2), blob('d', 1)];
        h.collections = {
            'test/doc1/history': [a, b].map((x, i) => ({ id: `h${i}`, data: { startTime: x.time, segment: x.bytes } })),
            'test/doc1/updates': [c, d].map((x, i) => ({ id: `u${i}`, data: { createdAt: x.time, update: x.bytes } })),
        };
        h.main = null;
        render(<App />);
        await load();
        await screen.findByText('ID: u0');
        applied.length = 0;
        fireEvent.click(screen.getByRole('button', { name: 'Deselect All' }));
        applied.length = 0;
        fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
        expect(applied.slice(0, 4)).toEqual(['b', 'a', 'd', 'c']);
    });
});
