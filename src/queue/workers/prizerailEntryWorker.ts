import { Worker } from 'bullmq';
import { ExecutorConfig } from '../../helpers/config';
import { logger } from '../../helpers/logger';
import { sendOnFail } from '../../helpers/alerts';
import { connection } from '../index';
import { initPrizerailEntryQueue, PRIZERAIL_ENTRY_QUEUE_NAME } from '../prizerailQueues';
import { PRIZERAIL_ENTRY_JOB_NAME, PrizerailEntryJobData } from '../types';
import { PrizerailClient } from '../../prizerail/client';
import { classifyEntryFailure } from '../../prizerail/failures';
import { entrantIdFor, walletAddressFor } from '../../prizerail/entries';
import { getPrizerailStore } from '../../prizerail/db';
import { failureStatus, type EntryOutcome } from '../../prizerail/entryLedger';
import type { PrizerailConfig } from '../../prizerail/config';
import type { PrizerailEntryEvent } from '../../prizerail/types';

const LOCK_DURATION_MS = 60_000;
// Plain HTTPS calls with no shared nonce, so a little parallelism is safe.
const CONCURRENCY = 2;
// BullMQ already backs off between job attempts; keep HTTP-level retries
// short so a 429 is not amplified (2 × 8 = 16 calls worst case, not 24+).
const CLIENT_MAX_ATTEMPTS = 2;

export function eventIdForOrder(orderId: string): string {
    return `order-${orderId}`;
}

// The private HMAC id stays the entrant's identity; the wallet rides along for
// display so winners can be verified on-chain. Prizerail keeps the stored
// wallet when an event leaves it out, so a non-EVM user just shows no wallet.
export function entryEventForOrder(
    orderId: string,
    user: string,
    entries: number,
    hmacKey: string,
): PrizerailEntryEvent {
    const event = { entrantId: entrantIdFor(user, hmacKey), entries, eventId: eventIdForOrder(orderId) };
    const walletAddress = walletAddressFor(user);
    return walletAddress ? { ...event, walletAddress } : event;
}

// Entries are not chain transactions, so DRY_RUN does not gate them against
// the sandbox: that is exactly where an operator wants to see them land. With
// a production key, DRY_RUN still means "touch nothing real".
export function shouldSkipForDryRun(dryRun: boolean, isSandbox: boolean): boolean {
    return dryRun && !isSandbox;
}

// The entries already went through (or the failure is already being handled):
// a ledger write error is logged, never allowed to change the job's outcome.
async function recordOutcome(
    config: ExecutorConfig,
    prizerail: PrizerailConfig,
    orderId: string,
    outcome: EntryOutcome,
): Promise<void> {
    try {
        await getPrizerailStore(config).recordEntryOutcome(prizerail.campaignSlug, orderId, outcome);
    } catch (err: unknown) {
        const reason = err instanceof Error ? err.message : String(err);
        logger.error(`prizerail-entry: orderId=${orderId} could not record status=${outcome.status}: ${reason}`);
    }
}

async function sendEntry(
    data: PrizerailEntryJobData,
    config: ExecutorConfig,
    prizerail: PrizerailConfig,
    client: PrizerailClient,
): Promise<void> {
    const { orderId, user, entries } = data;
    if (!Number.isInteger(entries) || entries <= 0) {
        logger.debug(`prizerail-entry: orderId=${orderId} entries=${entries} → nothing to send`);
        return;
    }

    const event = entryEventForOrder(orderId, user, entries, prizerail.entrantHmacKey);
    const { entrantId } = event;
    if (shouldSkipForDryRun(config.dryRun, prizerail.isSandbox)) {
        logger.info(
            `prizerail-entry[DRY_RUN]: would send orderId=${orderId} entries=${entries} entrant=${entrantId.slice(0, 12)}…`,
        );
        return;
    }

    // Record the reverse map BEFORE the call: if we crash between the two,
    // a retry re-sends (deduped by eventId) and the map is already there.
    const store = getPrizerailStore(config);
    await store.rememberEntrant(prizerail.campaignSlug, entrantId, user);
    // Per-order ledger row, also before the call: a failure below always has
    // a row to mark, so every order without its tickets shows up in the DB.
    await store.recordEntryAttempt({
        campaign: prizerail.campaignSlug,
        orderId,
        entrantId,
        wallet: user,
        entries,
        eventId: event.eventId,
    });

    const res = await client.sendIncrementEntries([event]);
    const duplicate = res.duplicates > 0;
    await recordOutcome(config, prizerail, orderId, {
        status: duplicate ? 'duplicate' : 'counted',
        drawingId: res.drawing?.id ?? null,
    });
    const outcome = duplicate ? 'duplicate (already counted)' : 'counted';
    logger.info(
        `prizerail-entry: orderId=${orderId} entries=${entries} → ${outcome} drawing=${res.drawing?.id ?? '?'} cutoff=${res.drawing?.cutoffAt ?? '?'} drawingEntrants=${res.entrantCount ?? '?'} drawingEntries=${res.totalEntries ?? '?'}`,
    );
}

export function startPrizerailEntryWorker(config: ExecutorConfig): void {
    const prizerail = config.prizerail;
    if (!prizerail) {
        logger.info('prizerail-entry: PRIZERAIL_API_KEY unset — worker not started');
        return;
    }

    initPrizerailEntryQueue();
    const client = new PrizerailClient({
        baseUrl: prizerail.baseUrl,
        apiKey: prizerail.apiKey,
        campaignSlug: prizerail.campaignSlug,
        maxAttempts: CLIENT_MAX_ATTEMPTS,
    });

    const worker = new Worker<PrizerailEntryJobData>(
        PRIZERAIL_ENTRY_QUEUE_NAME,
        async (job) => {
            if (job.name !== PRIZERAIL_ENTRY_JOB_NAME) {
                const msg = `prizerail-entry: unexpected job ${job.name} jobId= ${job.id}`;
                logger.warn(msg);
                await sendOnFail(config, msg);
                return;
            }
            try {
                await sendEntry(job.data, config, prizerail, client);
            } catch (err: unknown) {
                const kind = classifyEntryFailure(err);
                const reason = err instanceof Error ? err.message : String(err);
                logger.error(`prizerail-entry: orderId=${job.data.orderId} ${kind} failure: ${reason}`);
                const status = failureStatus(kind, job.attemptsMade, job.opts.attempts ?? 1);
                await recordOutcome(config, prizerail, job.data.orderId, { status, error: reason });
                if (kind === 'permanent') {
                    // The request itself is wrong (or this eventId is already
                    // taken): retrying cannot help. Alert and complete the job.
                    await sendOnFail(
                        config,
                        `Prizerail entry rejected\norderId= ${job.data.orderId}\nentries= ${job.data.entries}\n↳ ${reason}`,
                    );
                    return;
                }
                // Auth, paused campaign, 429, 5xx, transport: keep the job
                // alive. BullMQ retries with backoff; the final failure is
                // retained (see prizerailQueues) and alerted below.
                throw err;
            }
        },
        { connection, concurrency: CONCURRENCY, lockDuration: LOCK_DURATION_MS },
    );

    worker.on('error', (err) => logger.error(`❌ prizerail-entry: worker error: ${err?.message}`));
    worker.on('failed', (job, err) => {
        const msg = `❌ prizerail-entry: failed jobId= ${job?.id} attempt= ${job?.attemptsMade}/${job?.opts.attempts ?? 1}: ${err?.message}`;
        logger.warn(msg);
        if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
            void sendOnFail(
                config,
                `Prizerail entry gave up after retries — job retained for manual retry\n${msg}`,
            ).catch(() => {});
        }
    });

    logger.info(
        `▶️ prizerail-entry: started (campaign=${prizerail.campaignSlug} ${prizerail.isSandbox ? 'SANDBOX' : 'PRODUCTION'} base=${prizerail.baseUrl})`,
    );
}
