/**
 * In-memory stand-in for the Firestore and Storage calls squashDocument
 * makes, shared by the perf-o13-* tests. Every call yields to the event
 * loop once, like a round trip, and is logged as `+name` when issued and
 * `-name` when answered.
 */
import * as Y from 'yjs';
import { toBase64 } from 'lib0/buffer';

export const MAIN = 'docs/squash';

export const server = {
    docs: new Map<string, Record<string, any>>(),
    blobs: new Map<string, Uint8Array>(),
    log: [] as string[],
    /** Runs while a call is in flight; a throw fails the call. */
    during: null as null | ((call: string) => void | Promise<void>),
    /** Runs after a transaction's writes landed; a throw is a lost ack. */
    onCommitted: null as null | ((attempt: number) => void | Promise<void>),
    reset() {
        this.docs.clear();
        this.blobs.clear();
        this.log = [];
        this.during = null;
        this.onCommitted = null;
    },
};

async function call<T>(name: string, answer: () => T): Promise<T> {
    server.log.push(`+${name}`);
    await new Promise(resolve => setTimeout(resolve, 0));
    await server.during?.(name);
    server.log.push(`-${name}`);
    return answer();
}

const DELETE_FIELD = Symbol('deleteField');

const nameOf = (path: string) => path === MAIN ? 'main' : path.slice(MAIN.length + 1);

const refTo = (path: string) => ({ path, id: path.split('/').pop() });

const docSnap = (path: string) => {
    const data = server.docs.get(path);
    return { id: path.split('/').pop(), ref: refTo(path), exists: () => data !== undefined, data: () => data };
};

export function firestoreFake(actual: any): any {
    return {
        ...actual,
        doc: (_db: unknown, ...segments: string[]) => refTo(segments.join('/')),
        collection: (_db: unknown, ...segments: string[]) => refTo(segments.join('/')),
        query: (source: unknown) => source,
        orderBy: () => null,
        limit: () => null,
        serverTimestamp: () => 'now',
        deleteField: () => DELETE_FIELD,
        getDoc: (ref: any) => call(`get ${nameOf(ref.path)}`, () => docSnap(ref.path)),
        getDocs: (ref: any) => call(`query ${nameOf(ref.path)}`, () => ({
            docs: [...server.docs.keys()].filter(p => p.startsWith(`${ref.path}/`)).map(docSnap),
        })),
        /** Re-runs the body after a retryable failure, like the SDK. */
        runTransaction: async (_db: unknown, body: (transaction: any) => Promise<any>) => {
            for (let attempt = 1; ; attempt++) {
                const writes: (() => void)[] = [];
                const result = await body({
                    get: (ref: any) => call(`tx get ${nameOf(ref.path)}`, () => docSnap(ref.path)),
                    set: (ref: any, data: Record<string, any>, options?: { merge?: boolean }) => {
                        writes.push(() => {
                            const merged = { ...(options?.merge ? server.docs.get(ref.path) : {}), ...data };
                            for (const key of Object.keys(merged)) if (merged[key] === DELETE_FIELD) delete merged[key];
                            server.docs.set(ref.path, merged);
                        });
                    },
                    delete: (ref: any) => { writes.push(() => { server.docs.delete(ref.path); }); },
                });
                try {
                    if (writes.length > 0) {
                        await call('commit', () => writes.forEach(write => write()));
                        await server.onCommitted?.(attempt);
                    }
                    return result;
                } catch (e: any) {
                    if (attempt >= 5 || e?.code !== 'unavailable') throw e;
                }
            }
        },
    };
}

export function storageFake(actual: any): any {
    return {
        ...actual,
        ref: (_storage: unknown, fullPath: string) => ({ fullPath }),
        getBytes: (ref: any) => call(`download ${ref.fullPath}`, () => {
            const blob = server.blobs.get(ref.fullPath);
            if (!blob) throw Object.assign(new Error('missing'), { code: 'storage/object-not-found' });
            return blob.slice().buffer;
        }),
        uploadBytes: (ref: any, data: Uint8Array) => call(`upload ${ref.fullPath}`, () => {
            server.blobs.set(ref.fullPath, data.slice());
        }),
        deleteObject: (ref: any) => call(`delete ${ref.fullPath}`, () => {
            if (!server.blobs.delete(ref.fullPath)) throw Object.assign(new Error('missing'), { code: 'storage/object-not-found' });
        }),
    };
}

export const LOCK = `${MAIN}/metadata/lock_compaction`;

/** Stores `doc` as the committed snapshot at `version`. */
export function seedSnapshot(doc: Y.Doc, version: number, bytes: (b: Uint8Array) => unknown): void {
    const update = Y.encodeStateAsUpdate(doc);
    const sv = Y.encodeStateVector(doc);
    server.blobs.set('snap-old', update);
    server.docs.set(MAIN, {
        version,
        snapshotStoragePath: 'snap-old',
        stateVector: toBase64(sv),
        stateVectorContiguous: true,
        deleteSet: bytes(Y.encodeStateAsUpdate(doc, sv)),
    });
}

export function squashContext(doc: Y.Doc): any {
    return {
        db: {}, storage: {}, path: MAIN, uid: 'squasher', lockTTL: 60_000, cachedClockOffset: 0,
        isDestroyed: () => false, doc,
    };
}
