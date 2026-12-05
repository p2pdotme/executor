import { describe, expect, test } from 'bun:test';
import {
    entryEventForOrder,
    eventIdForOrder,
    shouldSkipForDryRun,
} from '../../../src/queue/workers/prizerailEntryWorker';
import { entrantIdFor } from '../../../src/prizerail/entries';

const KEY = 'test-hmac-key-with-enough-length';

describe('eventIdForOrder', () => {
    test('namespaces the order id', () => {
        expect(eventIdForOrder('42')).toBe('order-42');
    });
});

describe('entryEventForOrder', () => {
    test('keeps the HMAC entrant id and adds the checksummed wallet for display', () => {
        const user = '0x38de052901a8c10135cd503d14e3416b348561a4';
        expect(entryEventForOrder('42', user, 50, KEY)).toEqual({
            entrantId: entrantIdFor(user, KEY),
            entries: 50,
            eventId: 'order-42',
            walletAddress: '0x38DE052901A8c10135CD503D14e3416b348561A4',
        });
    });

    test('omits walletAddress when the user is not an EVM address', () => {
        const event = entryEventForOrder('7', 'not-a-wallet', 1, KEY);
        expect(event).toEqual({ entrantId: entrantIdFor('not-a-wallet', KEY), entries: 1, eventId: 'order-7' });
        expect('walletAddress' in event).toBe(false);
    });
});

describe('shouldSkipForDryRun', () => {
    test('never skips against the sandbox', () => {
        expect(shouldSkipForDryRun(true, true)).toBe(false);
        expect(shouldSkipForDryRun(false, true)).toBe(false);
    });

    test('skips only when dry-running with a production key', () => {
        expect(shouldSkipForDryRun(true, false)).toBe(true);
        expect(shouldSkipForDryRun(false, false)).toBe(false);
    });
});
