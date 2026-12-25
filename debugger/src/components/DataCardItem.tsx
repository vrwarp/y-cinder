import React, { useMemo, useState } from 'react';
import * as Y from 'yjs';
import { getUint8Array, sanitizeYjsTypes } from '../utils/yjs-utils';
import { PendingStructsBanner } from './PendingStructsBanner';

/** Structs shown initially, and added per "Load Next" click. */
const STRUCT_PAGE_SIZE = 250;

const shallowEqual = (a: any, b: any) =>
    a === b || (!!a && !!b
        && Object.keys(a).length === Object.keys(b).length
        && Object.keys(a).every(key => a[key] === b[key]));

const DataCardItemView = ({ data, renderData, theme, preStyle }: any) => {
    const [showRaw, setShowRaw] = useState(false);
    const [structLimit, setStructLimit] = useState(STRUCT_PAGE_SIZE);

    // Parse fields
    const createdBy = data.createdBy;
    let createdAt: string | null = null;
    if (data.createdAt) {
        if (data.createdAt.seconds !== undefined) {
            createdAt = new Date(data.createdAt.seconds * 1000).toLocaleString();
        } else if (typeof data.createdAt === 'string') {
            createdAt = new Date(data.createdAt).toLocaleString();
        }
    }

    const clientIDs = data.clientIDs ? data.clientIDs.join(', ') : '';
    const clientClocks = data.clientClocks ? data.clientClocks.join(', ') : '';

    // Only the two numbers are kept: getUint8Array may return a copy of the
    // blob, which the click handlers below would otherwise hold on to.
    const blob = data.update || data.segment || data.content;
    const { hasBinary, yjsBytes, structCount } = useMemo(() => {
        const bytes = getUint8Array(blob);
        let count = 0;
        if (bytes) {
            try {
                count = Y.decodeUpdate(bytes).structs.length;
            } catch (e) { }
        }
        return { hasBinary: !!bytes, yjsBytes: bytes ? bytes.length : 0, structCount: count };
    }, [blob]);

    const hasGridData = createdAt || clientIDs || yjsBytes > 0;

    return (
        <div style={{ fontSize: '13px', color: theme.text }}>
            <PendingStructsBanner pendingStructs={data.__pendingStructs} theme={theme} />
            {hasGridData ? (
                <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 12px', marginBottom: '8px' }}>
                    {createdAt && (
                        <>
                            <strong style={{ color: theme.textMuted }}>Created:</strong>
                            <span>{createdAt} {createdBy && <span>by <span style={{ fontFamily: 'monospace', background: theme.bg, padding: '2px 4px', borderRadius: '4px' }}>{createdBy}</span></span>}</span>
                        </>
                    )}

                    {clientIDs && (
                        <>
                            <strong style={{ color: theme.textMuted }}>Clients:</strong>
                            <span style={{ fontFamily: 'monospace' }}>{clientIDs} {clientClocks && `(Clocks: ${clientClocks})`}</span>
                        </>
                    )}

                    {(yjsBytes > 0) && (
                        <>
                            <strong style={{ color: theme.textMuted }}>Payload:</strong>
                            <span>
                                Yjs Update ({yjsBytes} bytes) - {structCount} structs
                                {(data.updateStoragePath || data.snapshotStoragePath) && (
                                    <span style={{ background: theme.primary, color: '#fff', padding: '2px 6px', borderRadius: '10px', fontSize: '10px', marginLeft: '6px', fontWeight: 'bold' }}>OFFLOADED</span>
                                )}
                            </span>
                        </>
                    )}

                    {data.__external_dependencies && data.__external_dependencies !== 'None (Self-contained)' && (
                         <>
                            <strong style={{ color: '#d97706' }}>Missing Deps:</strong>
                            <span style={{ color: '#d97706', fontFamily: 'monospace' }}>
                                {Array.isArray(data.__external_dependencies) 
                                    ? data.__external_dependencies.map((dep: any) => `client:${dep.client}@${dep.clock}`).join(', ')
                                    : 'Unknown'}
                            </span>
                         </>
                    )}
                </div>
            ) : null}

            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                    onClick={() => setShowRaw(!showRaw)}
                    style={{ background: 'transparent', border: 'none', color: theme.primary, cursor: 'pointer', padding: 0, fontSize: '12px', fontWeight: 'bold' }}
                >
                    {showRaw ? '▼ Hide Raw JSON' : '▶ Show Raw JSON'}
                </button>

                <button
                    onClick={() => {
                        try {
                            const jsonStr = JSON.stringify(data, (key, value) => {
                                const uintArr = getUint8Array(value);
                                if (uintArr) {
                                    try {
                                        return { decodedFull: sanitizeYjsTypes(Y.decodeUpdate(uintArr)) };
                                    } catch (e) { return `<Bytes ${uintArr.length} bytes>`; }
                                }
                                return value;
                            }, 2);
                            const blob = new Blob([jsonStr], { type: 'application/json' });
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `update_${data.id || 'data'}.json`;
                            a.click();
                            URL.revokeObjectURL(url);
                        } catch (e) {
                            console.error(e);
                            alert("Failed to export full JSON.");
                        }
                    }}
                    style={{ background: 'transparent', border: `1px solid ${theme.border}`, borderRadius: '4px', color: theme.textMuted, cursor: 'pointer', padding: '2px 8px', fontSize: '11px' }}
                >
                    ⬇ Download JSON
                </button>

                {hasBinary && (
                    <button
                        onClick={() => {
                            const file = new Blob([getUint8Array(blob)!], { type: 'application/octet-stream' });
                            const url = URL.createObjectURL(file);
                            const a = document.createElement('a');
                            a.href = url;
                            a.download = `update_${data.id || 'data'}.bin`;
                            a.click();
                            URL.revokeObjectURL(url);
                        }}
                        style={{ background: 'transparent', border: `1px solid ${theme.border}`, borderRadius: '4px', color: theme.textMuted, cursor: 'pointer', padding: '2px 8px', fontSize: '11px' }}
                    >
                        ⬇ Download Binary
                    </button>
                )}
            </div>

            {showRaw && (
                <pre style={{
                    ...preStyle,
                    marginTop: '8px',
                    padding: '8px',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    margin: 0
                }}>
                    {renderData(data, structLimit)}
                    {structCount > structLimit && (
                        <div style={{ marginTop: '8px', textAlign: 'center' }}>
                            <button
                                onClick={() => setStructLimit(prev => prev + STRUCT_PAGE_SIZE)}
                                style={{ background: theme.primary, border: 'none', borderRadius: '4px', color: '#fff', cursor: 'pointer', padding: '6px 12px', fontSize: '13px', fontWeight: 'bold' }}
                            >
                                {`Load Next ${STRUCT_PAGE_SIZE} Structs (${structLimit} / ${structCount} shown)`}
                            </button>
                        </div>
                    )}
                </pre>
            )}
        </div>
    );
};

// The app rebuilds `theme` and `preStyle` on every render, so compare them by
// value: otherwise each keystroke re-decodes the blob of every card. `data` is
// compared by identity, as a reload produces new objects.
export const DataCardItem = React.memo(DataCardItemView, (prev: any, next: any) =>
    prev.data === next.data
    && prev.renderData === next.renderData
    && shallowEqual(prev.theme, next.theme)
    && shallowEqual(prev.preStyle, next.preStyle));
