/**
 * In-memory Firestore + Cloud Storage for running compact() in the unit
 * suite. Counts the calls that cost reads, writes or transfer, and can
 * replay a transaction the way the SDK does after a failed commit
 * (Transaction bodies re-run up to 5 times).
 */
import { gunzipSync } from 'node:zlib';

export type Write =
    | { op: 'set'; path: string; data: Record<string, any>; merge: boolean }
    | { op: 'delete'; path: string };

/** What becomes of one transaction commit. */
export type CommitFault =
    /** Rejected: nothing is written, the SDK re-runs the body. */
    | 'contention'
    /** Applied, but the response never arrives: the SDK re-runs the body. */
    | 'lost-ack';

const DELETE_FIELD = Symbol('deleteField');
const PATH_SEPARATOR = '/';

export const server = {
    docs: new Map<string, Record<string, any>>(),
    blobs: new Map<string, Uint8Array>(),
    /** Every call, in order, as `<kind> <path>`. */
    calls: [] as string[],
    /** Decides the fate of each commit that writes something. */
    onCommit: null as ((writes: Write[]) => CommitFault | Error | null) | null,
    /** Runs before each upload resolves. */
    onUpload: null as ((path: string) => void | Promise<void>) | null,
    /** Sees each downloaded buffer. */
    onDownload: null as ((path: string, buffer: ArrayBuffer) => void) | null,
    autoId: 0,
    reset(): void {
        this.docs.clear();
        this.blobs.clear();
        this.calls.length = 0;
        this.onCommit = null;
        this.onUpload = null;
        this.onDownload = null;
        this.autoId = 0;
    },
    /** Documents directly inside a collection. */
    list(collectionPath: string): [string, Record<string, any>][] {
        const depth = collectionPath.split(PATH_SEPARATOR).length + 1;
        return [...this.docs].filter(([p]) => p.startsWith(`${collectionPath}/`) && p.split(PATH_SEPARATOR).length === depth);
    },
    count(kind: string): number {
        return this.calls.filter(c => c.startsWith(`${kind} `)).length;
    },
};

const firebaseError = (code: string) => Object.assign(new Error(code), { name: 'FirebaseError', code });

const docSnap = (ref: any, data: Record<string, any> | undefined) => ({
    id: ref.id,
    ref,
    exists: () => data !== undefined,
    data: () => data,
    metadata: { hasPendingWrites: false },
});

const docRef = (path: string) => ({ type: 'document', path, id: path.split(PATH_SEPARATOR).pop()! });

function apply(writes: Write[]): void {
    for (const w of writes) {
        if (w.op === 'delete') {
            server.docs.delete(w.path);
            continue;
        }
        const next = w.merge ? { ...server.docs.get(w.path) } : {};
        for (const [key, value] of Object.entries(w.data)) {
            if (value === DELETE_FIELD) delete next[key];
            else next[key] = value;
        }
        server.docs.set(w.path, next);
    }
}

function rows(q: any): [string, Record<string, any>][] {
    return server.list(q.path).slice(0, q.limit ?? Infinity);
}

export const fakeFirestore = {
    doc: (parent: any, ...segments: string[]) => segments.length === 0
        ? docRef(`${parent.path}/auto-${server.autoId++}`)
        : docRef(segments.join(PATH_SEPARATOR)),
    collection: (_db: unknown, ...segments: string[]) => ({ type: 'collection', path: segments.join(PATH_SEPARATOR) }),
    query: (ref: any, ...constraints: any[]) => Object.assign({ type: 'query', path: ref.path }, ...constraints),
    orderBy: () => ({}),
    limit: (n: number) => ({ limit: n }),
    serverTimestamp: () => ({ toMillis: () => Date.now() }),
    deleteField: () => DELETE_FIELD,
    getDoc: async (ref: any) => {
        server.calls.push(`getDoc ${ref.path}`);
        return docSnap(ref, server.docs.get(ref.path));
    },
    getDocFromServer: async (ref: any) => {
        server.calls.push(`getDoc ${ref.path}`);
        return docSnap(ref, server.docs.get(ref.path));
    },
    getDocs: async (q: any) => {
        server.calls.push(`getDocs ${q.path}`);
        const docs = rows(q).map(([p, data]) => docSnap(docRef(p), data));
        return { docs, size: docs.length, empty: docs.length === 0 };
    },
    getCountFromServer: async (q: any) => {
        server.calls.push(`count ${q.path}`);
        return { data: () => ({ count: rows(q).length }) };
    },
    runTransaction: async (_db: unknown, body: (transaction: any) => Promise<unknown>) => {
        for (let attempt = 1; ; attempt++) {
            const writes: Write[] = [];
            const result = await body({
                get: async (ref: any) => {
                    server.calls.push(`txGet ${ref.path}`);
                    return docSnap(ref, server.docs.get(ref.path));
                },
                set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
                    writes.push({ op: 'set', path: ref.path, data, merge: options?.merge === true });
                },
                delete: (ref: any) => { writes.push({ op: 'delete', path: ref.path }); },
            });
            const fault = writes.length > 0 ? server.onCommit?.(writes) ?? null : null;
            if (fault instanceof Error) throw fault;
            if (fault !== 'contention') {
                writes.forEach(w => server.calls.push(`${w.op} ${w.path}`));
                apply(writes);
            }
            if (fault === null) return result;
            if (attempt === 5) throw firebaseError(fault === 'contention' ? 'aborted' : 'unavailable');
        }
    },
};

export const fakeStorage = {
    ref: (_storage: unknown, path: string) => ({ fullPath: path }),
    uploadBytes: async (ref: any, bytes: Uint8Array, metadata?: { contentEncoding?: string }) => {
        server.calls.push(`upload ${ref.fullPath}`);
        await server.onUpload?.(ref.fullPath);
        server.blobs.set(ref.fullPath, metadata?.contentEncoding === 'gzip' ? new Uint8Array(gunzipSync(bytes)) : bytes);
    },
    getBytes: async (ref: any) => {
        server.calls.push(`download ${ref.fullPath}`);
        const blob = server.blobs.get(ref.fullPath);
        if (!blob) throw firebaseError('storage/object-not-found');
        const buffer = blob.slice().buffer;
        server.onDownload?.(ref.fullPath, buffer);
        return buffer;
    },
    deleteObject: async (ref: any) => {
        server.calls.push(`deleteBlob ${ref.fullPath}`);
        if (!server.blobs.delete(ref.fullPath)) throw firebaseError('storage/object-not-found');
    },
    getMetadata: async (ref: any) => {
        if (!server.blobs.has(ref.fullPath)) throw firebaseError('storage/object-not-found');
        return {};
    },
};
