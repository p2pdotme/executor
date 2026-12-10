// Per-order record of draw-entry sends (table prizerail_entries).
//
//   pending   → about to call Prizerail (first try)
//   retrying  → a temporary failure (5xx, 429, auth, transport); BullMQ retries
//   counted   → Prizerail counted the entries
//   duplicate → Prizerail had already counted this eventId
//   failed    → out of retries: tickets NOT given, the job is kept in Redis to retry
//   rejected  → Prizerail refused the request for good (400/404/422, conflict)
export type EntryStatus = 'pending' | 'retrying' | 'counted' | 'duplicate' | 'failed' | 'rejected';

export type EntryAttempt = {
    campaign: string;
    orderId: string;
    entrantId: string;
    wallet: string;
    entries: number;
    eventId: string;
};

export type EntryOutcome =
    | { status: 'counted' | 'duplicate'; drawingId: string | null }
    | { status: 'retrying' | 'failed' | 'rejected'; error: string };

export type EntryRow = EntryAttempt & {
    status: EntryStatus;
    attempts: number;
    lastError: string | null;
    drawingId: string | null;
    createdAt: string;
    updatedAt: string;
};

const MAX_ERROR_LENGTH = 1000;

export function truncateError(reason: string): string {
    return reason.length > MAX_ERROR_LENGTH ? `${reason.slice(0, MAX_ERROR_LENGTH)}…` : reason;
}

/**
 * Status to record after a failed send. A transient failure is 'retrying'
 * while BullMQ still has attempts left and 'failed' on the last one.
 * `attemptsMade` is BullMQ's count of attempts that failed BEFORE this one.
 */
export function failureStatus(
    kind: 'permanent' | 'transient',
    attemptsMade: number,
    maxAttempts: number,
): 'retrying' | 'failed' | 'rejected' {
    if (kind === 'permanent') return 'rejected';
    return attemptsMade + 1 >= maxAttempts ? 'failed' : 'retrying';
}
