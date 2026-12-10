import { describe, expect, test } from 'bun:test';
import { failureStatus, truncateError } from '../../src/prizerail/entryLedger';

describe('failureStatus', () => {
    test('a permanent failure is rejected on any attempt', () => {
        expect(failureStatus('permanent', 0, 8)).toBe('rejected');
        expect(failureStatus('permanent', 7, 8)).toBe('rejected');
    });

    test('a transient failure is retrying while attempts remain', () => {
        expect(failureStatus('transient', 0, 8)).toBe('retrying');
        expect(failureStatus('transient', 6, 8)).toBe('retrying');
    });

    test('a transient failure on the last attempt is failed', () => {
        expect(failureStatus('transient', 7, 8)).toBe('failed');
        expect(failureStatus('transient', 0, 1)).toBe('failed');
    });
});

describe('truncateError', () => {
    test('keeps short messages and cuts long ones', () => {
        expect(truncateError('HTTP 500')).toBe('HTTP 500');
        const cut = truncateError('x'.repeat(5000));
        expect(cut.length).toBe(1001);
        expect(cut.endsWith('…')).toBe(true);
    });
});
