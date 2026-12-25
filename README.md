# y-cinder

> [!NOTE]
> This project is a fork of [`y-fire`](https://github.com/podraven/y-fire) by [podraven](https://github.com/podraven).

**y-cinder** is a high-performance, serverless-ready Firestore provider for [Yjs](https://github.com/yjs/yjs). It enables real-time collaboration in your applications by synchronizing Yjs documents with Cloud Firestore.

Designed for efficiency and cost-optimization, y-cinder implements a smart tiered storage architecture to minimize Firestore reads and writes, making it ideal for high-traffic serverless deployments.

> [!IMPORTANT]
> **Built with Google Antigravity**
>
> This project is mostly written with **Google Antigravity**, an agentic development platform that brings the IDE into the agent-first era. Antigravity provides a "Mission Control" for managing autonomous agents capable of planning, coding, and verifying complex software tasks.

## Table of Contents

- [Features](#features)
- [Comparison with y-fire](#comparison-with-y-fire)
- [Architecture](#architecture)
- [Installation](#installation)
- [Usage](#usage)
- [Configuration](#configuration)
- [Firestore Rules](#firestore-rules)
- [Production Readiness](#production-readiness)
- [Contributors](#contributors)
- [License](#license)

## Features

- 🚀 **Serverless Optimized**: Built to work seamlessly in serverless environments.
- 📉 **Cost Efficient**: Granular, tiered storage (Snapshots, History, Updates) reduces Firestore costs.
- 🧹 **Auto-Compaction**: Automatically merges updates to maintain high read performance.
- 📦 **Subdocument Support**: Recursive handling of subdocuments within the same provider.
- ⚡ **Debounced Writes**: Smart buffering of updates to reduce write frequency.
- 🔒 **Distributed Locking**: Prevents race conditions during compaction.

## Comparison with y-fire

`y-cinder` diverges significantly from `y-fire` in its architectural philosophy. While `y-fire` is a **Hybrid (WebRTC + Firestore)** provider, `y-cinder` is a **Pure Firestore** provider.

| Feature | y-fire | y-cinder |
| :--- | :--- | :--- |
| **Architecture** | **Hybrid P2P**: Uses Firestore for discovery & persistence, WebRTC for real-time updates. | **Serverless**: Uses Firestore for *everything* (discovery, persistence, and real-time sync). |
| **Real-time Latency** | **Low (< 50ms)**: Peers talk directly via WebRTC. | **Medium (500ms - 1s)**: Updates must travel to Firestore and back to listeners. |
| **Network Requirements** | **Complex**: Requires open UDP ports, STUN/TURN servers, and NAT traversal. May be blocked by corporate firewalls. | **Simple**: Only requires standard HTTPS access to Google Cloud. Works behind strict firewalls and proxies. |
| **Statefulness** | **Stateful**: Peers must be online to share latest state efficiently. | **Stateless**: Clients can come and go; state is always durable in the DB. |
| **Storage Strategy** | Single document (content field) with periodic sync. | **Tiered Storage**: Snapshots, History Segments, and Updates. |

**Choose `y-fire` if:**
- You need the lowest possible latency (gaming, collaborative drawing).
- You want to minimize database writes to near-zero during active sessions.
- You can manage the complexity of WebRTC signaling and TURN servers.

**Choose `y-cinder` if:**
- You need a stateless, serverless architecture that "just works" (e.g., enterprise environments).
- You prioritize data durability and history management over sub-100ms latency.
- You want to avoid the complexity and cost of maintaining STUN/TURN infrastructure.

## Architecture

y-cinder uses a unique tiered storage approach to handle Yjs updates:

1.  **Snapshots** (Tier 1): Base documents containing the full state, optimized for fast initial load.
2.  **History Segments** (Tier 2): Merged batches of updates for efficient retrieval and history playback.
3.  **Updates** (Tier 3): Incremental changes from clients, debounced and batched.

This architecture allows y-cinder to provide fast load times and low latency while keeping Firestore billing in check.

## Installation

Since `y-cinder` is a specialized fork, it is not available on the public npm registry. Please install it directly from GitHub:

```bash
npm install git+https://github.com/vrwarp/y-cinder.git#HEAD
```

## Usage

Connect your Yjs document to Firestore using the `FireProvider`.

```typescript
import * as Y from "yjs";
import { FireProvider } from "y-cinder";
import { initializeApp } from "firebase/app";

// Initialize your Firebase app
const firebaseApp = initializeApp({ /* your config */ });

const ydoc = new Y.Doc();
const provider = new FireProvider({
  firebaseApp,
  ydoc,
  path: "documents/my-doc"
});

// Use ydoc as usual
// ...

// When done
// provider.destroy();
```

### Local persistence (y-indexeddb / y-idb)

The simplest correct ordering is to construct the provider once local persistence has loaded the document:

```typescript
const persistence = new IndexeddbPersistence("my-doc", ydoc);
await persistence.whenSynced;
const provider = new FireProvider({ firebaseApp, ydoc, path: "documents/my-doc" });
```

Initial sync then compares the server with the loaded state, and the provider never sees the load as a local edit. If the provider must be constructed first, pass `localReady: persistence.whenSynced`: initial sync still reads the server meanwhile, but waits for the load before comparing. Without it, a load that lands after initial sync has read the main document makes it download the whole Storage snapshot the device already holds, and lets old-epoch local state slip past the epoch fence (the new epoch's content is applied on top of it, duplicating it). On a fast connection, initial sync can complete slightly later with `localReady`, since it waits for the load.

## Configuration

The `FireProvider` constructor accepts the following configuration options:

| Option | Type | Required | Default | Description |
| :--- | :--- | :---: | :--- | :--- |
| `firebaseApp` | `FirebaseApp` | Yes | - | The initialized Firebase application instance. |
| `ydoc` | `Y.Doc` | Yes | - | The Yjs document to sync. |
| `path` | `string` | Yes | - | Firestore document path (e.g., `users/alice/notes/note-1`). |
| `maxUpdatesThreshold` | `number` | No | `50` | Number of updates before triggering compaction. |
| `maxWaitTime` | `number` | No | `500` | Debounce time (ms) for writing updates to Firestore. |
| `maxAggregationTime` | `number` | No | `maxWaitTime * 10` | Hard cap (ms) on how long the sliding debounce may defer a save during continuous editing, or while initial sync runs. |
| `gcCompaction` | `boolean` | No | `true` | Garbage-collect deleted content when compacting snapshots. Keeps long-lived documents proportional to live content instead of total historical churn. See [docs/performance.md](docs/performance.md). |
| `historyFoldThreshold` | `number` | No | `8` | History segments accumulated before compaction folds everything into the base snapshot. Between folds, compaction runs in cheap **delta mode** (pending updates → one history segment, `O(new data)`) instead of downloading/re-merging/re-uploading the whole snapshot every `maxUpdatesThreshold` updates. `1` restores the old always-fold behavior. Values above `100` behave like `100`: one fold merges at most 99 history segments (Firestore's 500-write transaction limit). |
| `subdocLoadingMode` | `'eager' \| 'lazy'` | No | `'eager'` | `'lazy'` defers syncing remote subdocuments until `subdoc.load()` is called (Yjs convention), avoiding N initial syncs + 3N listeners at startup for documents with many subdocs. |
| `localReady` | `Promise<unknown>` | No | - | Settles once local persistence has loaded `ydoc` (y-indexeddb / y-idb: `persistence.whenSynced`). Initial sync waits for it before comparing the local doc with the server; see [Local persistence](#local-persistence-y-indexeddb--y-idb). A rejection, or no settlement within 10 seconds, lets sync proceed without it. Not passed on to subdocument providers. |

### API Methods

- **`provider.destroy()`**:
  Stops synchronization and cleans up resources. Call this when the provider is no longer needed (e.g., component unmount) to prevent memory leaks and duplicate connections. Waits for any in-flight save and flushes pending updates. Online, the returned promise resolves once Firestore has committed those writes; if they are not acknowledged within 5 seconds (e.g. offline) it settles anyway, leaving the writes queued in the Firestore SDK to be sent on reconnect.
- **`provider.compact()`**:
  Manually triggers the compaction process. Usually handled automatically. Runs even while automatic compaction is backing off after a `compaction-failed` event.
- **`provider.squash()`**:
  Rebuilds the document into a brand-new **epoch**: content is cloned into a fresh Yjs id space, resetting the three things garbage-collected compaction cannot reclaim — tombstone structure, the delete-set, and the state vector (one entry per client that ever wrote). This is the floor reset for documents used for years; see [docs/performance.md](docs/performance.md) for the model, the safety fences, and the application contract (`epoch-changed` handling is required before any client calls this). If the local document changes while the squash is uploading or committing, nothing is committed and the result's `skippedReason` is `'local-changed'`; retry once the document is idle.
- **`provider.epoch`** (property):
  The epoch this provider is syncing (`0` for documents never squashed).
- **`provider.synced`** (property):
  `true` once initial sync has completed and real-time listeners are active. Drops back to `false` while the provider recovers from a listener error.

### Events

The provider extends `ObservableV2` and emits the following events:

| Event | Payload | Description |
| :--- | :--- | :--- |
| `sync` | `boolean` | Emitted when initial sync completes and real-time listeners are attached, and again each time a re-sync after a listener error completes. Follows the y-fire / y-* provider convention. |
| `saved` | `number` | Emitted after a local update batch is committed to Firestore, with the commit wall-clock time (`Date.now()`). The success counterpart to `save-rejected`. Updates made before initial sync read the local document (including local persistence loading into it) are committed by initial sync itself rather than saved again; `saved` is emitted for them once it succeeds. |
| `connection-error` | `{ code, message, error }` or, for a subdocument, `{ code, message, path, doc }` | `code: 'listener-error'`: a Firestore listener encountered an error. Firestore ends a listener once it errors, so the provider sets `synced` to `false`, detaches its listeners and re-syncs with backoff, which re-attaches them. `code: 'recursion-limit'` or `'subdoc-provider-failed'`: the subdocument `doc` at `path` is not synced, because it is nested too deeply or no provider can be created for its guid (e.g. one that makes no valid path, such as a URL). The parent keeps syncing. |
| `sync-failure` | `Error` | Emitted when a sync (initial, or a re-sync after a listener error) fails after all retry attempts, or when listeners keep failing right after each re-sync. Remote changes are no longer received. |
| `corrupted-document` | `{ docId: string, error: Error }` | Emitted when a corrupted Firestore document is quarantined. |
| `compaction-failed` | `{ error: Error, consecutiveFailures: number, retryInMs: number }` | Emitted when a compaction fails in a way retrying will not fix (e.g. an undecodable update document, a storage-backed update whose blob is gone, Storage rules or quota rejecting the snapshot upload). Pending updates stay in the `updates` collection and keep syncing, but the backlog stops shrinking, so initial sync reads more of it until the cause is fixed. Automatic compaction pauses for `retryInMs` (10 s, doubling per consecutive failure up to 30 min, plus jitter); the pause ends early once this client sees compaction progress, and `provider.compact()` still runs immediately. |
| `save-rejected` | See below | Emitted when a local update **cannot** be persisted to Firestore. The update is not dropped: it stays queued ahead of newer edits and is retried with the next save (or the `destroy()` flush). |
| `squashed` | `{ epoch: number, localState: Uint8Array \| null }` | Emitted on the client that successfully ran `squash()`. The provider has stopped syncing; rebuild the local document from the new epoch's snapshot and recreate providers. `localState` is the full old-epoch local state, as for `epoch-changed`: the new snapshot holds all of it except a local edit that raced the commit itself, which the application can re-apply. |
| `epoch-changed` | `{ previousEpoch: number, epoch: number, localState: Uint8Array \| null }` | Emitted when the server was squashed past this client's epoch. The provider has stopped syncing (nothing was applied — applying would duplicate content). `localState` is the full old-epoch local state for the application to inspect/merge; rebuild the local doc from the new snapshot and recreate providers. |

**`save-rejected` payload:**

```typescript
{
  code: 'document-too-large' | 'max-retries-exceeded';
  sizeBytes?: number;    // Present for document-too-large
  limitBytes?: number;   // Present for document-too-large (1MB)
  retries?: number;      // Present for max-retries-exceeded
  error: Error;          // The underlying error
  update: Uint8Array;    // The rejected Yjs update (for recovery)
}
```

**Example — handling oversized documents:**

```typescript
provider.on('save-rejected', (event) => {
  if (event.code === 'document-too-large') {
    console.error(`Document too large (${event.sizeBytes} bytes)`);
    // Recovery: save to IndexedDB, alert user, etc.
  }
});
```

## Firestore Rules

To ensure proper functionality, your Firestore security rules must allow **read and write** access to the document path and its subcollections.

```
match /path/to/your/document/{document=**} {
  allow read, write: if <your-auth-condition>;
}
```

y-cinder writes to the following subcollections:
- `updates`
- `history`
- `maintenance` (clock-skew measurement)
- `metadata` (compaction lock)
- `subdocs` (if using subdocuments)

Compaction deletes `updates` and `history` documents without reading them
first, so delete rules there should not depend on `resource.data`: such a
rule denies deleting a document that is already gone.

Cloud Storage rules must also allow read/write under the same path prefix —
compacted snapshots (`snapshot_*.bin`, with `ds_*.bin` / `tail_*.bin`
side blobs) and oversized updates (`large_updates/*.bin`) are stored there, gzip-compressed with
`Content-Encoding: gzip` (served compressed and inflated by the HTTP
stack, so `getBytes` returns the raw Yjs update):

```
match /path/to/your/document/{allPaths=**} {
  allow read, write: if <your-auth-condition>;
}
```

## Production Readiness

**Evaluation: Production Ready (Context Dependent)**

`y-cinder` is designed to solve the specific problem of using Firestore as a Yjs backend. It successfully addresses common pitfalls like read/write costs and initial load performance through its tiered architecture.

However, users should evaluate their specific constraints:

- **Latency**: Firestore snapshot listeners typically have higher latency (500ms - 1s) compared to dedicated WebSocket servers (< 50ms). This makes `y-cinder` excellent for collaborative editing (docs, notes) but unsuitable for high-frequency real-time applications like gaming or cursor tracking.
- **Cost vs. Scale**: While `y-cinder` is highly optimized, every keystroke debounced to a write is still a Firestore operation. Documents with extreme concurrency (50+ active users simultaneously) may still incur significant costs or hit Firestore's write rate limits on specific index ranges.
- **Client-Side Maintenance**: Compaction tasks are distributed among clients. While this keeps the architecture "serverless," it means active clients must burn some CPU and bandwidth to maintain database health.
- **Storage Limits**: Firestore has a strict 1MB limit per document. Updates and snapshots that exceed the inline limit are automatically offloaded to Cloud Storage with a lightweight pointer document, so large payloads do not fail. A `save-rejected` event (`code: 'document-too-large'`) is only emitted in the rare case of a server-side size rejection; `code: 'max-retries-exceeded'` covers persistent write failures (with exponential backoff between attempts). Both payloads include the affected update for consumer recovery; the provider also keeps it queued and retries it with the next save, because later edits from the same client cannot be integrated by peers without it.

## Contributors

- **[vrwarp](https://github.com/vrwarp)**

Original work by **[podraven](https://github.com/podraven)**.

## License

This project is licensed under the MIT License. Please include copies of the [y-fire license](https://github.com/podraven/y-fire/blob/main/LICENSE) when reusing or extending this code.
