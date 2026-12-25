// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, screen, cleanup } from '@testing-library/react';
import * as Y from 'yjs';
import { DataCardItem } from './DataCardItem';

const makeBytes = () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'hello');
    const update = Y.encodeStateAsUpdate(doc);
    // Like Firestore's Bytes: every call converts into a fresh array.
    return { toUint8Array: vi.fn(() => update.slice()) };
};

// New object identities on each call, like the app's inline styles.
const theme = () => ({ text: '#000', textMuted: '#666', bg: '#fff', primary: '#00f', border: '#ccc' });
const preStyle = () => ({ padding: '10px' });

describe('DataCardItem re-rendering', () => {
    afterEach(cleanup);

    it('does no work when the parent re-renders with equal props', () => {
        const bytes = makeBytes();
        const data = { id: 'u1', update: bytes };
        const renderData = vi.fn(() => 'raw');
        const card = () => <DataCardItem data={data} renderData={renderData} theme={theme()} preStyle={preStyle()} />;
        const { rerender } = render(card());
        fireEvent.click(screen.getByRole('button', { name: /Show Raw JSON/i }));
        bytes.toUint8Array.mockClear();
        renderData.mockClear();

        rerender(card());
        rerender(card());

        expect(bytes.toUint8Array).not.toHaveBeenCalled();
        expect(renderData).not.toHaveBeenCalled();
    });

    it('still re-renders when the data or a style value changes', () => {
        const renderData = vi.fn(() => 'raw');
        const { rerender } = render(
            <DataCardItem data={{ createdBy: 'a', createdAt: { seconds: 1 } }} renderData={renderData} theme={theme()} preStyle={preStyle()} />);
        const data = { createdBy: 'b', createdAt: { seconds: 1 } };
        rerender(<DataCardItem data={data} renderData={renderData} theme={theme()} preStyle={preStyle()} />);
        expect(screen.getByText('b')).toBeTruthy();

        rerender(<DataCardItem data={data} renderData={renderData} theme={{ ...theme(), bg: 'rgb(1, 2, 3)' }} preStyle={preStyle()} />);
        expect(screen.getByText('b').style.background).toBe('rgb(1, 2, 3)');
    });
});
