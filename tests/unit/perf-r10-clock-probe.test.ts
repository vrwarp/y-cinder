import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { setDoc, getDoc, deleteDoc } from '@firebase/firestore';
import { measureClockSkew } from '../../src/locking';

vi.mock('@firebase/firestore', () => {
    let ids = 0;
    return {
        doc: vi.fn((_parent: unknown, id?: string) => ({ id: id ?? `auto${++ids}` })),
        collection: vi.fn(() => ({})),
        getDoc: vi.fn(),
        setDoc: vi.fn(),
        deleteDoc: vi.fn(async () => {}),
        runTransaction: vi.fn(),
        serverTimestamp: vi.fn(() => ({})),
    };
});

describe('clock-skew probe whose write is not acknowledged', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(1_000_000);
        vi.mocked(setDoc).mockReset();
        vi.mocked(deleteDoc).mockClear();
        vi.mocked(getDoc).mockReset().mockImplementation(async () => ({
            data: () => ({ t: { toMillis: () => Date.now() + 5000 } }),
        }) as any);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('queues its delete behind the write, then measures with a second probe', async () => {
        let ack!: () => void;
        vi.mocked(setDoc)
            .mockImplementationOnce(() => new Promise<void>((resolve) => { ack = resolve; }))
            .mockResolvedValue(undefined);

        const offset = measureClockSkew({} as any, 'docs/a', 'me');
        await vi.advanceTimersByTimeAsync(30_000);

        // Queued while the write is still pending, so both are persisted
        const probe = vi.mocked(setDoc).mock.calls[0][0];
        expect(deleteDoc).toHaveBeenCalledTimes(1);
        expect(vi.mocked(deleteDoc).mock.calls[0][0]).toBe(probe);

        ack();
        expect(await offset).toBe(5000);
        expect(setDoc).toHaveBeenCalledTimes(2);
        // Each probe is deleted exactly once
        expect(deleteDoc).toHaveBeenCalledTimes(2);
        expect(vi.mocked(deleteDoc).mock.calls[1][0]).toBe(vi.mocked(setDoc).mock.calls[1][0]);
        expect(vi.getTimerCount()).toBe(0);
    });

    it('costs one probe and leaves no timer when acknowledged in time', async () => {
        vi.mocked(setDoc).mockResolvedValue(undefined);

        expect(await measureClockSkew({} as any, 'docs/a', 'me')).toBe(5000);
        expect(setDoc).toHaveBeenCalledTimes(1);
        expect(deleteDoc).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });
});
