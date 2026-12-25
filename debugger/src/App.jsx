import React, { useState, useEffect, useRef, useMemo } from 'react';
import { initializeApp, getApps, deleteApp } from 'firebase/app';
import { getFirestore, doc, getDoc, collection, getDocs, connectFirestoreEmulator } from 'firebase/firestore';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';
import { getStorage, connectStorageEmulator, ref as storageRef, getBytes } from 'firebase/storage';
import * as Y from 'yjs';

import { extractYDocState, getUint8Array, validateBlob, formatDataForDisplay } from './utils/yjs-utils';
import { parseFirebaseConfig } from './utils/config-parser';
import { DataCardItem } from './components/DataCardItem';
import { computeCompactedState } from './utils/compaction-utils';
import { PendingStructsBanner } from './components/PendingStructsBanner';

const DOWNLOAD_CONCURRENCY = 8;

// Oldest first, by a Firestore Timestamp field
const byTime = (field) => (a, b) =>
  (a[field]?.seconds || 0) - (b[field]?.seconds || 0) || (a[field]?.nanoseconds || 0) - (b[field]?.nanoseconds || 0);

const NO_COMPACTION = { source: null, data: null, error: null };

function App() {
  const [docPath, setDocPath] = useState(import.meta.env.VITE_DEFAULT_DOC_PATH || 'test/doc1');
  const [projectId, setProjectId] = useState(import.meta.env.VITE_DEFAULT_PROJECT_ID || 'demo-y-cinder');
  const [apiKey, setApiKey] = useState(import.meta.env.VITE_DEFAULT_API_KEY || '');
  const [appId, setAppId] = useState(import.meta.env.VITE_DEFAULT_APP_ID || '');
  const [authDomain, setAuthDomain] = useState(import.meta.env.VITE_DEFAULT_AUTH_DOMAIN || '');
  const [pastedConfig, setPastedConfig] = useState('');
  const [useEmulator, setUseEmulator] = useState(import.meta.env.VITE_USE_EMULATOR !== 'false');
  const [db, setDb] = useState(null);
  const [storage, setStorage] = useState(null);

  const [user, setUser] = useState(null);
  const [authError, setAuthError] = useState(null);
  const [authInstance, setAuthInstance] = useState(null);

  const [baseDoc, setBaseDoc] = useState(null);
  const [updates, setUpdates] = useState([]);
  const [history, setHistory] = useState([]);
  const [selectedUpdateIds, setSelectedUpdateIds] = useState(new Set());
  const [useBaseDoc, setUseBaseDoc] = useState(true);
  const [corruptedIds, setCorruptedIds] = useState(new Map()); // id -> error message

  // Result of the last compaction test, tagged with the combined state it ran on
  const [compaction, setCompaction] = useState(NO_COMPACTION);
  // Bumped when a new compaction starts
  const compactionRun = useRef(0);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [sortOrder, setSortOrder] = useState('desc');
  const [clientFilter, setClientFilter] = useState('');

  const handlePasteConfig = () => {
    try {
      const config = parseFirebaseConfig(pastedConfig);
      if (!config) return;

      if (config.projectId) setProjectId(config.projectId);
      if (config.apiKey) setApiKey(config.apiKey);
      if (config.appId) setAppId(config.appId);
      if (config.authDomain) setAuthDomain(config.authDomain);

      setPastedConfig('');
    } catch (e) {
      setError(e.message);
      console.error("Parse error:", e);
    }
  };

  useEffect(() => {
    let app;
    // Cleanup any existing apps in the background
    if (getApps().length) {
      getApps().forEach(a => deleteApp(a).catch(console.error));
    }

    try {
      const config = {
        projectId,
        storageBucket: useEmulator ? 'default-bucket' : `${projectId}.firebasestorage.app`
      };
      if (!useEmulator) {
        if (apiKey) config.apiKey = apiKey;
        if (appId) config.appId = appId;
        if (authDomain) config.authDomain = authDomain;
      }

      // Initialize with a unique name to prevent duplicate-app errors
      // during hot-reloads or rapid configuration changes
      app = initializeApp(config, `app-${Date.now()}`);

      const firestore = getFirestore(app);
      const storageInstance = getStorage(app);

      if (useEmulator) {
        connectFirestoreEmulator(firestore, '127.0.0.1', 8080);
        connectStorageEmulator(storageInstance, '127.0.0.1', 9199);
      }

      setDb(firestore);
      setStorage(storageInstance);
      setError(null);

      if (!useEmulator) {
        const auth = getAuth(app);
        setAuthInstance(auth);

        const unsubscribe = onAuthStateChanged(auth, (u) => {
          setUser(u);
        });

        return () => {
          unsubscribe();
          deleteApp(app).catch(console.error);
        };
      } else {
        setAuthInstance(null);
        setUser(null);
        return () => { deleteApp(app).catch(console.error); };
      }
    } catch (err) {
      console.error("Firebase init error:", err);
      setError(`Failed to initialize Firebase: ${err.message}`);
      setDb(null);
      setStorage(null);
    }
  }, [projectId, apiKey, appId, authDomain, useEmulator]);

  const handleLogin = async () => {
    if (!authInstance) return;
    setAuthError(null);
    try {
      const provider = new GoogleAuthProvider();
      await signInWithPopup(authInstance, provider);
    } catch (err) {
      setAuthError(err.message);
    }
  };

  const handleLogout = async () => {
    if (!authInstance) return;
    try {
      await signOut(authInstance);
    } catch (err) {
      console.error(err);
    }
  };



  const loadData = async () => {
    if (!db) {
      setError("Database not initialized.");
      return;
    }
    setLoading(true);
    setError(null);
    const newCorrupted = new Map();
    let offloaded = [];
    try {
      // Same order as the provider's initial sync: compaction moves data from
      // updates to history to the main document, so any other order can miss
      // data that a concurrent compaction moves between two reads.
      const updatesRef = collection(db, `${docPath}/updates`);
      const updatesSnap = await getDocs(updatesRef);
      const updatesList = updatesSnap.docs.map(d => ({ id: d.id, ...d.data() }));

      // Offloaded payloads download alongside the remaining reads, a few at a
      // time: a backlog can hold thousands of them
      offloaded = storage ? updatesList.filter(u => u.updateStoragePath && !u.update) : [];
      const downloadNext = async () => {
        for (let u = offloaded.pop(); u; u = offloaded.pop()) {
          try {
            const sRef = storageRef(storage, u.updateStoragePath);
            const buffer = await getBytes(sRef);
            u.update = new Uint8Array(buffer);
          } catch (e) {
            console.error(`Failed to load update ${u.id} from storage`, e);
            newCorrupted.set(u.id, "Failed to load update from storage: " + e.message);
          }
        }
      };
      const downloads = Promise.all(Array.from({ length: DOWNLOAD_CONCURRENCY }, downloadNext));

      const historyRef = collection(db, `${docPath}/history`);
      const historySnap = await getDocs(historyRef);
      const historyList = historySnap.docs.map(d => ({ id: d.id, ...d.data() }));
      // Validate each history segment
      historyList.forEach(h => {
        const err = validateBlob(h.segment);
        if (err) newCorrupted.set(h.id, err);
      });

      const docRef = doc(db, docPath);
      const docSnap = await getDoc(docRef);
      const data = docSnap.exists() ? docSnap.data() : null;
      if (data) {

        // Fetch from Cloud Storage if configured
        if (data.snapshotStoragePath && storage) {
          try {
            const sRef = storageRef(storage, data.snapshotStoragePath);
            const buffer = await getBytes(sRef);
            data.content = new Uint8Array(buffer);
          } catch (e) {
            console.error("Failed to load snapshot from storage", e);
            newCorrupted.set('__base__', "Failed to load snapshot from storage: " + e.message);
          }
        }

        // Validate base snapshot
        if (data.content) {
          const err = validateBlob(data.content);
          if (err) newCorrupted.set('__base__', err);
        }
      }

      await downloads;
      // Validate each update
      updatesList.forEach(u => {
        if (!newCorrupted.has(u.id)) {
          const err = validateBlob(u.update);
          if (err) newCorrupted.set(u.id, err);
        }
      });
      // Publish everything at once: state set between reads renders (and
      // merges) a mix of this document and the previously loaded one
      setBaseDoc(data);
      setUpdates(updatesList);
      // Select only non-corrupted updates by default
      setSelectedUpdateIds(new Set(updatesList.filter(u => !newCorrupted.has(u.id)).map(u => u.id)));
      setHistory(historyList);
      setCorruptedIds(newCorrupted);
    } catch (e) {
      offloaded.length = 0; // nothing will show them: start no more downloads
      console.error(e);
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  // Derived during render: going through state would render the whole page
  // twice per change, first with the previous combined result
  const combinedDocData = useMemo(() => {
    if (!baseDoc && history.length === 0 && updates.length === 0) {
      return null;
    }

    const ydoc = new Y.Doc();
    const applyUpdateData = (updateData) => {
      const uint8Arr = getUint8Array(updateData);
      if (uint8Arr) {
        try {
          Y.applyUpdate(ydoc, uint8Arr);
        } catch (err) {
          console.error("Failed applying update to Y.Doc", err);
        }
      }
    };

    if (useBaseDoc && baseDoc && baseDoc.content) applyUpdateData(baseDoc.content);
    // Documents arrive in ID order, which is random. Applied that way most
    // updates wait as pending structs, which Yjs re-merges again and again
    [...history].sort(byTime('startTime')).forEach(h => applyUpdateData(h.segment));
    [...updates].sort(byTime('createdAt')).forEach(u => {
      if (selectedUpdateIds.has(u.id)) {
        applyUpdateData(u.update);
      }
    });

    return extractYDocState(ydoc);
  }, [baseDoc, history, updates, selectedUpdateIds, useBaseDoc]);

  // Release a result for other source data: it holds two document states. The
  // update happens during render, so the old result is never shown
  if (compaction.source && compaction.source !== combinedDocData) setCompaction(NO_COMPACTION);
  const current = compaction.source === combinedDocData ? compaction : null;
  const compactedDocData = current?.data ?? null;
  const compactionError = current?.error ?? null;

  const toggleUpdateSelection = (id) => {
    const newSet = new Set(selectedUpdateIds);
    if (newSet.has(id)) {
      newSet.delete(id);
    } else {
      newSet.add(id);
    }
    setSelectedUpdateIds(newSet);
  };

  // Corrupted updates cannot be selected: their checkboxes are disabled
  const selectableIds = updates.filter(u => !corruptedIds.has(u.id)).map(u => u.id);
  const allSelected = selectableIds.length > 0 && selectedUpdateIds.size === selectableIds.length;
  const toggleAllUpdates = () => {
    setSelectedUpdateIds(new Set(allSelected ? [] : selectableIds));
  };

  const handleTestCompaction = async () => {
    const run = ++compactionRun.current;
    const source = combinedDocData;
    try {
      setCompaction(c => ({ ...c, error: null }));
      const compactedState = await computeCompactedState({
        useBaseDoc,
        baseDoc,
        history,
        updates,
        selectedUpdateIds
      });
      if (run !== compactionRun.current) return;
      setCompaction({ source, data: compactedState, error: null });
    } catch (err) {
      console.error("Compaction failed:", err);
      if (run !== compactionRun.current) return;
      setCompaction({ source, data: null, error: err.message || 'Failed to compact updates' });
    }
  };

  // Modern UI Styles
  const theme = {
    bg: '#f3f4f6',
    panelBg: '#ffffff',
    border: '#e5e7eb',
    text: '#1f2937',
    textMuted: '#6b7280',
    primary: '#3b82f6',
    primaryHover: '#2563eb',
    danger: '#ef4444',
    success: '#10b981',
    headerBg: '#1f2937',
    headerText: '#ffffff',
    radius: '8px',
    shadow: '0 4px 6px -1px rgba(0, 0, 0, 0.1), 0 2px 4px -1px rgba(0, 0, 0, 0.06)'
  };

  const panelStyle = {
    background: theme.panelBg,
    borderRadius: theme.radius,
    boxShadow: theme.shadow,
    padding: '20px',
    border: `1px solid ${theme.border}`,
    marginBottom: '20px'
  };

  const inputStyle = {
    padding: '8px 12px',
    borderRadius: '4px',
    border: `1px solid ${theme.border}`,
    fontSize: '14px',
    width: '100%',
    boxSizing: 'border-box',
    marginBottom: '10px'
  };

  const btnStyle = {
    background: theme.primary,
    color: '#fff',
    border: 'none',
    padding: '10px 16px',
    borderRadius: '4px',
    cursor: 'pointer',
    fontWeight: 'bold',
    fontSize: '14px',
    transition: 'background 0.2s'
  };

  const preStyle = {
    background: '#f8fafc',
    padding: '12px',
    borderRadius: '4px',
    border: `1px solid ${theme.border}`,
    overflowX: 'auto',
    fontSize: '13px',
    fontFamily: 'monospace',
    color: '#334155'
  };

  // These scale with the document, so compute them only when the states change.
  const isMatch = React.useMemo(() => (
    combinedDocData && compactedDocData
      ? stableStringify(combinedDocData) === stableStringify(compactedDocData)
      : null
  ), [combinedDocData, compactedDocData]);
  const combinedJson = React.useMemo(
    () => combinedDocData && JSON.stringify(combinedDocData, null, 2), [combinedDocData]);
  const compactedJson = React.useMemo(
    () => compactedDocData && JSON.stringify(compactedDocData, null, 2), [compactedDocData]);

  return (
    <div style={{ background: theme.bg, minHeight: '100vh', color: theme.text, fontFamily: 'system-ui, -apple-system, sans-serif' }}>
      <header style={{ background: theme.headerBg, color: theme.headerText, padding: '16px 24px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', boxShadow: '0 2px 4px rgba(0,0,0,0.1)' }}>
        <h1 style={{ margin: 0, fontSize: '20px', fontWeight: '600' }}>y-cinder Debugger</h1>
        {useEmulator ? (
          <span style={{ background: theme.success, padding: '4px 8px', borderRadius: '12px', fontSize: '12px', fontWeight: 'bold' }}>Emulator Mode</span>
        ) : (
          <span style={{ background: theme.primary, padding: '4px 8px', borderRadius: '12px', fontSize: '12px', fontWeight: 'bold' }}>Production Mode</span>
        )}
      </header>

      <div style={{ maxWidth: '1600px', margin: '0 auto', padding: '24px', display: 'grid', gridTemplateColumns: '300px 1fr', gap: '24px' }}>

        {/* Left Sidebar: Config & Controls */}
        <aside style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>

          <div style={panelStyle}>
            <h3 style={{ marginTop: 0, marginBottom: '16px', fontSize: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '8px' }}>Environment</h3>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '16px', cursor: 'pointer', fontSize: '14px' }}>
              <input type="checkbox" checked={useEmulator} onChange={(e) => setUseEmulator(e.target.checked)} style={{ width: '16px', height: '16px' }} />
              Use Local Emulator
            </label>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <label htmlFor="project-id" style={{ fontSize: '12px', fontWeight: 'bold', color: theme.textMuted }}>Project ID</label>
              <input id="project-id" style={inputStyle} value={projectId} onChange={e => setProjectId(e.target.value)} />

              {!useEmulator && (
                <>
                  <label htmlFor="api-key" style={{ fontSize: '12px', fontWeight: 'bold', color: theme.textMuted }}>API Key</label>
                  <input id="api-key" style={inputStyle} value={apiKey} onChange={e => setApiKey(e.target.value)} />

                  <label htmlFor="app-id" style={{ fontSize: '12px', fontWeight: 'bold', color: theme.textMuted }}>App ID</label>
                  <input id="app-id" style={inputStyle} value={appId} onChange={e => setAppId(e.target.value)} />

                  <label htmlFor="auth-domain" style={{ fontSize: '12px', fontWeight: 'bold', color: theme.textMuted }}>Auth Domain</label>
                  <input id="auth-domain" style={inputStyle} value={authDomain} onChange={e => setAuthDomain(e.target.value)} />

                  <div style={{ marginTop: '12px', borderTop: `1px solid ${theme.border}`, paddingTop: '12px' }}>
                    <label htmlFor="pasted-config" style={{ fontSize: '12px', fontWeight: 'bold', color: theme.textMuted, display: 'block', marginBottom: '4px' }}>Paste Config Object</label>
                    <textarea
                      id="pasted-config"
                      value={pastedConfig}
                      onChange={e => setPastedConfig(e.target.value)}
                      placeholder={`const firebaseConfig = {\n  apiKey: "...",\n  ...\n};`}
                      style={{ ...inputStyle, height: '80px', fontFamily: 'monospace', resize: 'vertical' }}
                    />
                    <button onClick={handlePasteConfig} style={{ ...btnStyle, width: '100%', background: theme.textMuted }}>Parse Config</button>
                  </div>
                </>
              )}
            </div>
          </div>

          {!useEmulator && (
            <div style={panelStyle}>
              <h3 style={{ marginTop: 0, marginBottom: '16px', fontSize: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '8px' }}>Authentication</h3>
              {user ? (
                <div>
                  <p style={{ fontSize: '14px', marginBottom: '12px', wordBreak: 'break-all' }}>Logged in: <strong>{user.email}</strong></p>
                  <button onClick={handleLogout} style={{ ...btnStyle, background: theme.danger, width: '100%' }}>Sign Out</button>
                </div>
              ) : (
                <div>
                  <button onClick={handleLogin} style={{ ...btnStyle, width: '100%' }}>Sign In with Google</button>
                </div>
              )}
              {authError && <div style={{ color: theme.danger, marginTop: '12px', fontSize: '13px' }}>{authError}</div>}
            </div>
          )}

          <div style={panelStyle}>
            <h3 style={{ marginTop: 0, marginBottom: '16px', fontSize: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '8px' }}>Document Loader</h3>
            <label htmlFor="doc-path" style={{ fontSize: '12px', fontWeight: 'bold', color: theme.textMuted, display: 'block', marginBottom: '4px' }}>Firestore Document Path</label>
            <input
              id="doc-path"
              style={inputStyle}
              value={docPath}
              onChange={e => setDocPath(e.target.value)}
              placeholder="e.g. test/doc1"
            />
            <button
              onClick={loadData}
              disabled={loading || !db || (!useEmulator && !user)}
              style={{ ...btnStyle, width: '100%', opacity: (loading || !db || (!useEmulator && !user)) ? 0.7 : 1 }}
            >
              {loading ? 'Loading...' : 'Load Document'}
            </button>
            {error && <div style={{ color: theme.danger, marginTop: '12px', fontSize: '13px', padding: '8px', background: '#fef2f2', borderRadius: '4px' }}>{error}</div>}
          </div>
        </aside>

        {/* Right Main Area: Data Viewer */}
        <main style={{ display: 'flex', flexDirection: 'column', gap: '24px', minWidth: 0 }}>

          {/* Top Row: Components View */}
          {/* Corruption Summary Banner */}
          {corruptedIds.size > 0 && (
            <div style={{ ...panelStyle, background: '#fef2f2', border: `1px solid ${theme.danger}`, marginBottom: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' }}>
                <span style={{ fontSize: '18px' }}>⚠️</span>
                <h3 style={{ margin: 0, fontSize: '16px', color: theme.danger }}>Corrupted Documents Detected ({corruptedIds.size})</h3>
              </div>
              <div style={{ fontSize: '13px', color: '#991b1b' }}>
                {Array.from(corruptedIds.entries()).map(([id, err]) => (
                  <div key={id} style={{ padding: '4px 0', borderBottom: '1px solid #fecaca' }}>
                    <strong>{id === '__base__' ? 'Base Snapshot' : `ID: ${id}`}</strong> — {err}
                  </div>
                ))}
              </div>
              <div style={{ fontSize: '12px', color: '#9ca3af', marginTop: '8px' }}>
                Corrupted items are excluded from the combined state and marked below.
              </div>
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '20px' }}>

            {/* Base Document */}
            <div style={{ ...panelStyle, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '8px' }}>
                <h2 style={{ margin: 0, fontSize: '16px' }}>
                  Base Document
                  {corruptedIds.has('__base__') && <span style={{ background: theme.danger, color: '#fff', padding: '2px 6px', borderRadius: '10px', fontSize: '10px', marginLeft: '8px', fontWeight: 'bold' }}>CORRUPTED</span>}
                </h2>
                {baseDoc && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', cursor: 'pointer', color: theme.textMuted }}>
                    <input
                      type="checkbox"
                      checked={useBaseDoc}
                      onChange={(e) => setUseBaseDoc(e.target.checked)}
                      disabled={corruptedIds.has('__base__')}
                    />
                    Include
                  </label>
                )}
              </div>
              <div style={{ flex: 1, overflowY: 'auto', maxHeight: '500px' }}>
                {baseDoc ? (
                  <>
                    {corruptedIds.has('__base__') && (
                      <div style={{ background: '#fef2f2', border: `1px solid #fecaca`, borderRadius: '4px', padding: '8px', marginBottom: '8px', fontSize: '12px', color: '#991b1b' }}>
                        ⚠ {corruptedIds.get('__base__')}
                      </div>
                    )}
                    <DataCard data={baseDoc} renderData={formatDataForDisplay} theme={theme} preStyle={preStyle} />
                  </>
                ) : (
                  <div style={{ padding: '20px', textAlign: 'center', color: theme.textMuted, fontSize: '14px', background: '#f9fafb', borderRadius: '4px' }}>Not loaded or not found</div>
                )}
              </div>
            </div>

            {/* History */}
            <div style={{ ...panelStyle, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '8px' }}>
                <h2 style={{ margin: 0, fontSize: '16px' }}>
                  History <span style={{ background: '#e5e7eb', padding: '2px 8px', borderRadius: '10px', fontSize: '12px' }}>{history.length}</span>
                  {history.some(h => corruptedIds.has(h.id)) && <span style={{ background: theme.danger, color: '#fff', padding: '2px 6px', borderRadius: '10px', fontSize: '10px', marginLeft: '8px', fontWeight: 'bold' }}>{history.filter(h => corruptedIds.has(h.id)).length} CORRUPTED</span>}
                </h2>
              </div>
              <div style={{ flex: 1, overflowY: 'auto', maxHeight: '500px' }}>
                {history.length > 0 ? history.map(h => (
                  <div key={h.id} style={{
                    border: `1px solid ${corruptedIds.has(h.id) ? theme.danger : theme.border}`,
                    borderRadius: '6px',
                    padding: '12px',
                    marginBottom: '12px',
                    background: corruptedIds.has(h.id) ? '#fef2f2' : '#fff'
                  }}>
                    <div style={{ fontSize: '12px', fontWeight: 'bold', color: corruptedIds.has(h.id) ? theme.danger : theme.textMuted, marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                      ID: {h.id}
                      {corruptedIds.has(h.id) && <span style={{ background: theme.danger, color: '#fff', padding: '1px 5px', borderRadius: '8px', fontSize: '10px' }}>⚠ CORRUPTED</span>}
                    </div>
                    {corruptedIds.has(h.id) && (
                      <div style={{ background: '#fff5f5', border: '1px solid #fecaca', borderRadius: '4px', padding: '6px', marginBottom: '6px', fontSize: '11px', color: '#991b1b' }}>
                        {corruptedIds.get(h.id)}
                      </div>
                    )}
                    <DataCard data={h} renderData={formatDataForDisplay} theme={theme} preStyle={preStyle} />
                  </div>
                )) : (
                  <div style={{ padding: '20px', textAlign: 'center', color: theme.textMuted, fontSize: '14px', background: '#f9fafb', borderRadius: '4px' }}>No history segments</div>
                )}
              </div>
            </div>

            {/* Updates */}
            <div style={{ ...panelStyle, display: 'flex', flexDirection: 'column', marginBottom: 0 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginBottom: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '12px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <h2 style={{ margin: 0, fontSize: '16px' }}>
                    Updates <span style={{ background: '#e5e7eb', padding: '2px 8px', borderRadius: '10px', fontSize: '12px' }}>{updates.length}</span>
                    {updates.some(u => corruptedIds.has(u.id)) && <span style={{ background: theme.danger, color: '#fff', padding: '2px 6px', borderRadius: '10px', fontSize: '10px', marginLeft: '8px', fontWeight: 'bold' }}>{updates.filter(u => corruptedIds.has(u.id)).length} CORRUPTED</span>}
                  </h2>
                  {updates.length > 0 && (
                    <button onClick={toggleAllUpdates} style={{ background: 'transparent', border: `1px solid ${theme.border}`, padding: '4px 8px', borderRadius: '4px', fontSize: '12px', cursor: 'pointer' }}>
                      {allSelected ? 'Deselect All' : 'Select All'}
                    </button>
                  )}
                </div>

                <div style={{ display: 'flex', gap: '8px' }}>
                  <select value={sortOrder} onChange={e => setSortOrder(e.target.value)} style={{ padding: '6px', borderRadius: '4px', border: `1px solid ${theme.border}`, fontSize: '13px', background: '#fff' }}>
                    <option value="desc">Newest First</option>
                    <option value="asc">Oldest First</option>
                  </select>
                  <input
                    value={clientFilter}
                    onChange={e => setClientFilter(e.target.value)}
                    placeholder="Filter Client ID..."
                    style={{ padding: '6px', borderRadius: '4px', border: `1px solid ${theme.border}`, fontSize: '13px', width: '100%', boxSizing: 'border-box' }}
                  />
                </div>
              </div>

              <div style={{ flex: 1, overflowY: 'auto', maxHeight: '450px' }}>
                {updates.length > 0 ? updates
                  .filter(u => {
                    if (!clientFilter) return true;
                    const filterLower = clientFilter.toLowerCase();
                    if (u.createdBy && u.createdBy.toLowerCase().includes(filterLower)) return true;
                    return false;
                  })
                  .sort((a, b) => {
                    const diff = (a.createdAt?.seconds || 0) - (b.createdAt?.seconds || 0)
                      || (a.createdAt?.nanoseconds || 0) - (b.createdAt?.nanoseconds || 0);
                    return sortOrder === 'desc' ? -diff : diff;
                  })
                  .map(u => (
                    <div key={u.id} style={{
                      border: `1px solid ${corruptedIds.has(u.id) ? theme.danger : selectedUpdateIds.has(u.id) ? theme.primary : theme.border}`,
                      borderRadius: '6px',
                      padding: '12px',
                      marginBottom: '12px',
                      background: corruptedIds.has(u.id) ? '#fef2f2' : selectedUpdateIds.has(u.id) ? '#eff6ff' : '#fff',
                      transition: 'all 0.2s'
                    }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', marginBottom: '8px' }}>
                        <input
                          type="checkbox"
                          checked={selectedUpdateIds.has(u.id)}
                          onChange={() => toggleUpdateSelection(u.id)}
                          disabled={corruptedIds.has(u.id)}
                          style={{ width: '16px', height: '16px', cursor: corruptedIds.has(u.id) ? 'not-allowed' : 'pointer' }}
                        />
                        <span style={{ fontSize: '13px', fontWeight: 'bold', color: corruptedIds.has(u.id) ? theme.danger : theme.textMuted, display: 'flex', alignItems: 'center', gap: '6px' }}>
                          ID: {u.id}
                          {corruptedIds.has(u.id) && <span style={{ background: theme.danger, color: '#fff', padding: '1px 5px', borderRadius: '8px', fontSize: '10px' }}>⚠ CORRUPTED</span>}
                        </span>
                      </label>
                      {corruptedIds.has(u.id) && (
                        <div style={{ background: '#fff5f5', border: '1px solid #fecaca', borderRadius: '4px', padding: '6px', marginBottom: '6px', fontSize: '11px', color: '#991b1b' }}>
                          {corruptedIds.get(u.id)}
                        </div>
                      )}
                      <div style={{ opacity: selectedUpdateIds.has(u.id) && !corruptedIds.has(u.id) ? 1 : 0.6 }}>
                        <DataCard data={u} renderData={formatDataForDisplay} theme={theme} preStyle={preStyle} />
                      </div>
                    </div>
                  )) : (
                  <div style={{ padding: '20px', textAlign: 'center', color: theme.textMuted, fontSize: '14px', background: '#f9fafb', borderRadius: '4px' }}>No pending updates</div>
                )}
              </div>
            </div>

          </div>

          {/* Bottom Row: Combined Result & Compaction */}
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '20px' }}>
            {/* Combined Result */}
            <div style={{ ...panelStyle, background: '#f8fafc', border: `1px solid ${theme.primary}`, boxShadow: `0 4px 6px -1px rgba(59, 130, 246, 0.1)`, marginBottom: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '12px' }}>
                <h2 style={{ margin: 0, fontSize: '18px', color: theme.primary }}>Fully Combined Document State</h2>
                <div style={{ fontSize: '13px', color: theme.textMuted }}>
                  Applying: Base + History + {selectedUpdateIds.size} Selected Update(s)
                </div>
              </div>
              <PendingStructsBanner pendingStructs={combinedDocData?.__pendingStructs} theme={theme} />
              <pre style={{ ...preStyle, background: '#fff', maxHeight: '400px', border: `1px solid ${theme.border}` }}>
                {combinedDocData ? combinedJson : 'No combined data (load a document first)'}
              </pre>
            </div>

            {/* Compaction Result */}
            <div style={{ ...panelStyle, background: '#f8fafc', border: `1px solid ${theme.success}`, boxShadow: `0 4px 6px -1px rgba(16, 185, 129, 0.1)`, marginBottom: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px', borderBottom: `1px solid ${theme.border}`, paddingBottom: '12px' }}>
                <h2 style={{ margin: 0, fontSize: '18px', color: theme.success, display: 'flex', alignItems: 'center', gap: '8px' }}>
                  Compacted Document State
                  {isMatch !== null && (
                    <span style={{
                      background: isMatch ? theme.success : theme.danger,
                      color: '#fff',
                      padding: '2px 8px',
                      borderRadius: '12px',
                      fontSize: '11px',
                      fontWeight: 'bold',
                      textTransform: 'uppercase'
                    }}>
                      {isMatch ? 'Matches Combined' : 'Mismatch'}
                    </span>
                  )}
                </h2>
                <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
                  {compactionError && <span style={{ color: theme.danger, fontSize: '12px' }}>{compactionError}</span>}
                  <button onClick={handleTestCompaction} style={{ ...btnStyle, background: theme.success, padding: '6px 12px' }}>
                    Test Compaction
                  </button>
                </div>
              </div>
              <PendingStructsBanner pendingStructs={compactedDocData?.__pendingStructs} theme={theme} />
              <pre style={{ ...preStyle, background: '#fff', maxHeight: '400px', border: `1px solid ${theme.border}` }}>
                {compactedDocData ? compactedJson : 'Click "Test Compaction" to compute'}
              </pre>
            </div>
          </div>

        </main>
      </div>
    </div>
  );
}

// A card decodes its Yjs blob on every render. `theme`, `preStyle` and
// `renderData` never change in value, so only new `data` needs a re-render.
const DataCard = React.memo(DataCardItem, (prev, next) => prev.data === next.data);

// Yjs key order depends on the order structs were integrated, which differs
// between sequential and merged application of the same updates.
const stableStringify = (data) => JSON.stringify(data, (key, value) => (
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value
));

export default App;
