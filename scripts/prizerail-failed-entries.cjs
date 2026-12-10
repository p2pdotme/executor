#!/usr/bin/env node
// List Prizerail entry jobs that gave up after all retries, and optionally
// save them to Postgres (table prizerail_entries, status 'failed').
//
//   REDIS_URL=<executor redis> node scripts/prizerail-failed-entries.cjs [--since=2026-12-09] [--csv] [--save]
//
// --save also needs DATABASE_URL, PRIZERAIL_API_KEY and PRIZERAIL_ENTRANT_HMAC_KEY
// (read from the environment or .env), and the table must exist: deploy the
// executor version that creates it first. Rows the worker already wrote are
// never overwritten.
//
// These are the orders whose tickets were never counted. Each one is still
// retryable from Redis: eventId order-<orderId> is deduped by Prizerail.
const path = require('path');
const { createHmac } = require('crypto');
const { Queue } = require('bullmq');
const IORedis = require('ioredis');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const QUEUE_NAME = 'prizerail-entry-calls'; // src/queue/prizerailQueues.ts
const CAMPAIGNS = { prod: 'p2p-ramp', sandbox: 'p2pme-p2pdotme-orders' }; // src/prizerail/config.ts

function parseArgs(argv) {
    const since = argv.find((a) => a.startsWith('--since='))?.slice('--since='.length);
    const sinceMs = since ? Date.parse(since) : 0;
    if (since && Number.isNaN(sinceMs)) throw new Error(`bad --since date: ${since}`);
    return { sinceMs, csv: argv.includes('--csv'), save: argv.includes('--save') };
}

// Must match src/prizerail/entries.ts entrantIdFor.
function entrantIdFor(wallet, hmacKey) {
    return createHmac('sha256', hmacKey).update(wallet.trim().toLowerCase()).digest('hex');
}

function saveEnv() {
    const databaseUrl = process.env.DATABASE_URL?.trim();
    const apiKey = process.env.PRIZERAIL_API_KEY?.trim();
    const hmacKey = process.env.PRIZERAIL_ENTRANT_HMAC_KEY?.trim();
    if (!databaseUrl || !apiKey || !hmacKey) {
        throw new Error('--save needs DATABASE_URL, PRIZERAIL_API_KEY and PRIZERAIL_ENTRANT_HMAC_KEY');
    }
    const campaign = apiKey.startsWith('pr_sandbox_') ? CAMPAIGNS.sandbox : CAMPAIGNS.prod;
    return { databaseUrl, hmacKey, campaign };
}

async function saveRows(rows) {
    const { Pool } = require('pg');
    const { databaseUrl, hmacKey, campaign } = saveEnv();
    const pool = new Pool({ connectionString: databaseUrl, max: 1 });
    let inserted = 0;
    try {
        for (const r of rows) {
            const res = await pool.query(
                `INSERT INTO prizerail_entries
                     (campaign, order_id, entrant_id, wallet, entries, event_id, status, attempts, last_error, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, 'failed', $7, $8, $9, now())
                 ON CONFLICT (campaign, order_id) DO NOTHING`,
                [
                    campaign,
                    String(r.orderId),
                    entrantIdFor(r.user, hmacKey),
                    r.user.trim().toLowerCase(),
                    r.entries,
                    `order-${r.orderId}`,
                    r.attempts,
                    r.reason.slice(0, 1000),
                    r.enqueuedAt,
                ],
            );
            inserted += res.rowCount ?? 0;
        }
    } finally {
        await pool.end();
    }
    console.error(`Saved to prizerail_entries (campaign=${campaign}): ${inserted} new, ${rows.length - inserted} already there.`);
}

async function main() {
    const { sinceMs, csv, save } = parseArgs(process.argv.slice(2));
    const url = process.env.REDIS_URL;
    if (!url) throw new Error('set REDIS_URL to the executor Redis');

    const connection = new IORedis(url, { maxRetriesPerRequest: null });
    const queue = new Queue(QUEUE_NAME, { connection });
    let rows;
    try {
        const [failed, counts] = await Promise.all([
            queue.getFailed(0, -1),
            queue.getJobCounts('failed', 'waiting', 'delayed', 'active'),
        ]);
        rows = failed
            .filter((j) => (j.finishedOn ?? j.timestamp) >= sinceMs)
            .sort((a, b) => a.timestamp - b.timestamp)
            .map((j) => ({
                orderId: j.data.orderId,
                user: j.data.user,
                entries: j.data.entries,
                attempts: j.attemptsMade,
                enqueuedAt: new Date(j.timestamp).toISOString(),
                failedAt: j.finishedOn ? new Date(j.finishedOn).toISOString() : '',
                reason: (j.failedReason ?? '').replace(/\s+/g, ' ').slice(0, 160),
            }));

        if (csv) {
            const cols = Object.keys(rows[0] ?? { orderId: 0 });
            console.log(cols.join(','));
            rows.forEach((r) => console.log(cols.map((c) => JSON.stringify(r[c] ?? '')).join(',')));
        } else {
            console.table(rows);
        }
        const total = rows.reduce((s, r) => s + (r.entries || 0), 0);
        console.error(`\n${rows.length} failed orders, ${total} entries not given.`);
        console.error(`Queue now: ${JSON.stringify(counts)}`);
        if (counts.failed >= 500) {
            console.error('WARNING: failed set is at its 500 cap: older failures were evicted and are NOT listed.');
        }
    } finally {
        await queue.close();
        await connection.quit();
    }

    if (save && rows.length > 0) await saveRows(rows);
}

main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
});
