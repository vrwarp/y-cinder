/**
 * Subdocument Management Module
 *
 * Manages the lifecycle of Yjs subdocuments, creating and destroying
 * FireProvider instances for each subdocument as they are added/removed
 * from parent documents.
 *
 * ## Subdocument Storage
 *
 * Subdocuments are stored using a flat path structure to avoid Firestore's
 * path depth limitations:
 * ```
 * {parentPath}/subdocs/{subdocGuid}/
 * ```
 *
 * ## Recursion Limiting
 *
 * To prevent infinite recursion (and potential DoS), subdocuments have a
 * maximum depth limit (MAX_SUBDOC_DEPTH). When exceeded, the subdocument
 * is not synced and a 'connection-error' event is emitted.
 *
 * @module subdocs
 */

import * as Y from "yjs";
import { FirebaseApp } from "@firebase/app";
import { DEFAULTS } from "./types";

/**
 * Event emitted when subdocuments change.
 */
export interface SubdocsEvent {
    added: Set<Y.Doc>;
    removed: Set<Y.Doc>;
    loaded: Set<Y.Doc>;
}

/**
 * Context for subdocument management.
 */
export interface SubdocContext {
    /** Firebase app instance */
    firebaseApp: FirebaseApp;
    /** Parent document path */
    parentPath: string;
    /** Current recursion depth */
    depth: number;
    /** Maximum updates threshold (inherited) */
    maxUpdatesThreshold: number;
    /** Maximum wait time (inherited) */
    maxWaitTime: number;
    /** Debounce deferral cap (inherited) */
    maxAggregationTime: number;
    /** Whether compaction garbage-collects deleted content (inherited) */
    gcCompaction: boolean;
    /** History segments before compaction folds into the snapshot (inherited) */
    historyFoldThreshold: number;
    /** Lock TTL (inherited) */
    lockTTL: number;
    /** Compaction limit (inherited) */
    compactionLimit: number;
    /** Offline persistence configuration (inherited) */
    persistence?: { enabled: boolean };
    /**
     * Parent's measured clock offset, shared so each subdoc provider does
     * not spend 3 Firestore ops re-measuring per-client clock skew.
     */
    cachedClockOffset?: number;
    /**
     * 'lazy' only starts providers for subdocs whose shouldLoad flag is
     * set (locally created, autoLoad, or explicitly load()ed) — the Yjs
     * lazy-loading convention. 'eager' starts a provider for every subdoc.
     */
    subdocLoadingMode?: 'eager' | 'lazy';
    /** Factory to create new providers */
    createProvider: (config: any) => any;
    /** Callback to emit connection errors */
    onConnectionError?: (error: SubdocError) => void;
}

/**
 * Error emitted when subdocument operations fail.
 */
export interface SubdocError {
    code: string;
    message: string;
    path: string;
    doc: Y.Doc;
}

/**
 * Map of subdocument GUIDs to their providers.
 */
export type SubProviderMap = Map<string, any>;

/**
 * The subdocument instance each provider was started for. Providers are
 * keyed by guid, but moving or replacing a subdoc gives its guid a new
 * Y.Doc instance, and only the removed instance's provider may be torn down.
 */
const providerDocs = new WeakMap<object, Y.Doc>();

/**
 * Other instances of each provider's guid that asked for a provider while
 * it was bound to an earlier instance: a subdoc moved by inserting the copy
 * before deleting the original, or a second reference to the same guid.
 * One of them takes the guid over when the bound instance is removed.
 */
const waitingDocs = new WeakMap<object, Set<Y.Doc>>();

/**
 * Destroys of removed subdocs' providers that have not settled yet, by the
 * map each provider was removed from. Every one may still be flushing its
 * subdoc's last edits, so destroyAllSubdocs waits for them too.
 */
const pendingDestroys = new WeakMap<SubProviderMap, Set<Promise<void>>>();

/**
 * Handles subdocument events (added, removed, loaded).
 * 
 * This function manages the lifecycle of subdocument providers:
 * - For added/loaded subdocs: Creates a new provider
 * - For removed subdocs: Destroys the provider bound to that instance and
 *   hands its guid to another instance of it waiting for a provider
 * 
 * @param event - The subdocs event from Y.Doc
 * @param ctx - Subdocument context
 * @param subProviders - Map of existing subdocument providers
 * 
 * @example
 * ```typescript
 * doc.on('subdocs', (event) => {
 *   handleSubdocs(event, context, subProviders);
 * });
 * ```
 */
export function handleSubdocs(
    event: SubdocsEvent,
    ctx: SubdocContext,
    subProviders: SubProviderMap
): void {
    const { added, removed, loaded } = event;

    // Handle removed subdocs first: moving or replacing a subdoc in one
    // transaction removes the old instance and adds a new one with the same
    // guid in a single event, and the new instance needs its own provider.
    // Only the provider bound to the removed instance is destroyed, so the
    // second event Yjs emits when it then destroys that instance is a no-op.
    //
    // A removed instance that is already destroyed was unloaded by
    // subdoc.destroy() (also run on every subdoc when the parent is
    // destroyed), and Yjs added an unloaded placeholder with the same guid
    // in its place. That placeholder waits for load() in either mode.
    const unloaded = new Set<string>();
    removed.forEach(subdoc => {
        const guid = subdoc.guid;
        if (subdoc.isDestroyed) {
            unloaded.add(guid);
        }
        const provider = subProviders.get(guid);
        if (provider && providerDocs.get(provider) === subdoc) {
            const pending = pendingDestroys.get(subProviders) ?? new Set<Promise<void>>();
            pendingDestroys.set(subProviders, pending);
            const destroyed: Promise<void> = Promise.resolve(provider.destroy()).catch((err: unknown) => {
                console.error(`Failed to destroy subdoc provider ${guid}:`, err);
            }).then(() => {
                pending.delete(destroyed);
            });
            pending.add(destroyed);
            subProviders.delete(guid);

            // Hand the guid to an instance that waited for it, unless that
            // instance is removed too or the parent is being destroyed
            // (which destroys every subdoc in turn).
            waitingDocs.get(provider)?.forEach(other => {
                const parent = (other._item?.parent as Y.AbstractType<any> | undefined)?.doc;
                if (!removed.has(other) && !parent?.isDestroyed) {
                    startSubdocProvider(other, ctx, subProviders);
                }
            });
        } else if (provider) {
            waitingDocs.get(provider)?.delete(subdoc);
        }
    });

    // Handle added subdocs.
    // In lazy mode, remote-arriving subdocs (shouldLoad === false) are NOT
    // synced yet: a document with hundreds of subdocs would otherwise pay
    // an initial sync plus three Firestore listeners per subdoc at
    // startup. They sync when the app calls subdoc.load(), which re-emits
    // them in the `loaded` set below. Locally created subdocs and
    // autoLoad subdocs have shouldLoad === true and sync immediately.
    added.forEach(subdoc => {
        if (!subdoc.shouldLoad &&
            (ctx.subdocLoadingMode === 'lazy' || unloaded.has(subdoc.guid))) {
            return;
        }
        startSubdocProvider(subdoc, ctx, subProviders);
    });

    // Handle loaded subdocs (explicit subdoc.load() calls). Yjs also lists
    // a subdoc here when it is added with shouldLoad set: the loop above
    // has tried that one, and a failure must not be reported twice.
    loaded.forEach(subdoc => {
        if (!added.has(subdoc)) {
            startSubdocProvider(subdoc, ctx, subProviders);
        }
    });
}

/**
 * Starts a provider for a subdocument.
 * 
 * Checks recursion depth limit and creates a new provider if allowed.
 * Emits a connection error if the depth limit is exceeded.
 * 
 * @param subdoc - The subdocument to sync
 * @param ctx - Subdocument context
 * @param subProviders - Map of existing subdocument providers
 * @returns The created provider, or null if depth limit exceeded, the
 *   subdoc is destroyed or its provider cannot be created
 * 
 * @example
 * ```typescript
 * const provider = startSubdocProvider(subdoc, context, subProviders);
 * if (!provider) {
 *   console.warn('Subdoc depth limit exceeded');
 * }
 * ```
 */
export function startSubdocProvider(
    subdoc: Y.Doc,
    ctx: SubdocContext,
    subProviders: SubProviderMap
): any | null {
    const guid = subdoc.guid;

    // A subdoc inserted and destroyed in the same transaction is reported
    // as added; a destroyed Y.Doc never syncs again.
    if (subdoc.isDestroyed) {
        return null;
    }

    // Already have a provider for this guid. If it is bound to another
    // instance, this one waits and takes over once that instance is removed.
    const existing = subProviders.get(guid);
    if (existing) {
        if (providerDocs.get(existing) !== subdoc) {
            const waiting = waitingDocs.get(existing) ?? new Set<Y.Doc>();
            waitingDocs.set(existing, waiting.add(subdoc));
        }
        return existing;
    }

    const subPath = `${ctx.parentPath}/subdocs/${guid}`;

    // Check recursion depth limit
    if (ctx.depth >= DEFAULTS.MAX_SUBDOC_DEPTH) {
        console.warn(`Max subdocument depth exceeded at ${ctx.parentPath}`);

        ctx.onConnectionError?.({
            code: 'recursion-limit',
            message: 'Max subdocument recursion depth exceeded',
            path: subPath,
            doc: subdoc,
        });

        return null;
    }

    // Create new provider with inherited configuration.
    //
    // The constructor throws when the guid makes no valid path (a URL, an
    // empty string). This runs inside Yjs's 'subdocs' event, where an
    // exception would skip the other subdocs and leave the parent document
    // with a transaction it never finishes cleaning up: Yjs then emits no
    // 'update' again, so nothing is saved, and keeps every later
    // transaction alive. One bad subdoc must not cost the parent its sync.
    let provider: any;
    try {
        provider = ctx.createProvider({
            firebaseApp: ctx.firebaseApp,
            ydoc: subdoc,
            path: subPath,
            maxUpdatesThreshold: ctx.maxUpdatesThreshold,
            maxWaitTime: ctx.maxWaitTime,
            maxAggregationTime: ctx.maxAggregationTime,
            gcCompaction: ctx.gcCompaction,
            historyFoldThreshold: ctx.historyFoldThreshold,
            depth: ctx.depth + 1,
            lockTTL: ctx.lockTTL,
            compactionLimit: ctx.compactionLimit,
            persistence: ctx.persistence,
            cachedClockOffset: ctx.cachedClockOffset,
            subdocLoadingMode: ctx.subdocLoadingMode,
        });
    } catch (err) {
        console.error(`Failed to start a provider for subdoc ${guid}:`, err);

        ctx.onConnectionError?.({
            code: 'subdoc-provider-failed',
            message: err instanceof Error ? err.message : String(err),
            path: subPath,
            doc: subdoc,
        });

        return null;
    }

    providerDocs.set(provider, subdoc);
    subProviders.set(guid, provider);
    return provider;
}

/**
 * Destroys all subdocument providers, and waits for those of subdocs
 * removed earlier that are still being destroyed: destroying the parent
 * document removes every subdoc first, so a caller that destroys the
 * document and then awaits its provider would otherwise return (and a
 * serverless function exit) before any subdoc's final flush.
 * 
 * P0.6 FIX: Uses Promise.allSettled instead of Promise.all to ensure
 * all subdocs are destroyed even if one fails. Logs individual failures.
 * 
 * @param subProviders - Map of subdocument providers
 * @returns Promise that resolves when all providers are destroyed
 * 
 * @example
 * ```typescript
 * await destroyAllSubdocs(subProviders);
 * ```
 */
export async function destroyAllSubdocs(subProviders: SubProviderMap): Promise<void> {
    const destroyPromises = Array.from(subProviders.entries()).map(
        async ([guid, provider]) => {
            try {
                await provider.destroy();
            } catch (err) {
                console.error(`Failed to destroy subdoc provider ${guid}:`, err);
                throw err; // Rethrow so allSettled records it as rejected
            }
        }
    );

    // Already started, each with its own flush deadline (they never reject)
    const earlier = Array.from(pendingDestroys.get(subProviders) ?? []);

    // P0.6 FIX: Use allSettled to ensure all subdocs attempt destruction
    const results = await Promise.allSettled(destroyPromises);
    await Promise.all(earlier);

    // Log any failures (but don't throw - we want cleanup to continue)
    const failures = results.filter(r => r.status === 'rejected');
    if (failures.length > 0) {
        console.warn(`${failures.length} subdoc(s) failed to destroy properly`);
    }

    subProviders.clear();
}

/**
 * Gets statistics about subdocument providers.
 * 
 * @param subProviders - Map of subdocument providers
 * @returns Object with subdoc statistics
 */
export function getSubdocStats(subProviders: SubProviderMap): {
    count: number;
    guids: string[];
} {
    return {
        count: subProviders.size,
        guids: Array.from(subProviders.keys()),
    };
}
