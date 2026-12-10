import { Pool } from 'pg';
import { PRIZERAIL_SCHEMA_SQL } from './schema';
import type { PayoutDecision, PayoutStatus } from './payout';
import type { WinnerRecord } from './winners';
import { truncateError, type EntryAttempt, type EntryOutcome, type EntryRow, type EntryStatus } from './entryLedger';

// Postgres-backed ledger for the Prizerail programme: the entrant map
// (pseudonymous id → wallet) and one row per winner carrying its payout
// state. Redis stays queue-only; this is the record of money owed, so it
// lives somewhere durable.

export type WinnerRow = {
    campaign: string;
    drawingId: string;
    position: number;
    drawingNumber: number | null;
    drawingStatus: string;
    drawAt: string;
    entrantId: string;
    wallet: string | null;
    amountCents: number;
    heldForManualPayout: boolean;
    publicityRequired: boolean;
    publicityStatus: string | null;
    publicityUrl: string | null;
    fundingKind: string | null;
    fundingStatus: string | null;
    fundingTxHash: string | null;
    // Why Prizerail has not released the prize yet; null = released.
    releaseBlocked: string | null;
    payoutStatus: PayoutStatus;
    holdReason: string | null;
    alerted: boolean;
    txHash: string | null;
    paidAt: string | null;
    attempts: number;
    lastError: string | null;
    // Mined nonce of the prize wallet at claim time (see payout worker).
    sendNonce: number | null;
    recordedAt: number;
    updatedAt: number;
};

export type UpsertResult = {
    inserted: boolean;
    alerted: boolean;
    payoutStatus: PayoutStatus;
    releaseBlocked: string | null;
    // The prize went from blocked to released and nobody has been told yet.
    releaseAlertDue: boolean;
};

type RawRow = Record<string, unknown>;

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function toRow(r: RawRow): WinnerRow {
    return {
        campaign: String(r.campaign),
        drawingId: String(r.drawing_id),
        position: Number(r.position),
        drawingNumber: r.drawing_number === null ? null : Number(r.drawing_number),
        drawingStatus: String(r.drawing_status),
        drawAt: new Date(r.draw_at as string).toISOString(),
        entrantId: String(r.entrant_id),
        wallet: r.wallet === null ? null : String(r.wallet),
        amountCents: Number(r.amount_cents),
        heldForManualPayout: Boolean(r.held_for_manual_payout),
        publicityRequired: Boolean(r.publicity_required),
        publicityStatus: text(r.publicity_status),
        publicityUrl: text(r.publicity_url),
        fundingKind: text(r.funding_kind),
        fundingStatus: text(r.funding_status),
        fundingTxHash: text(r.funding_tx_hash),
        releaseBlocked: text(r.release_blocked),
        payoutStatus: String(r.payout_status) as PayoutStatus,
        holdReason: r.hold_reason === null ? null : String(r.hold_reason),
        alerted: Boolean(r.alerted),
        txHash: r.tx_hash === null ? null : String(r.tx_hash),
        paidAt: r.paid_at === null ? null : new Date(r.paid_at as string).toISOString(),
        attempts: Number(r.attempts),
        lastError: r.last_error === null ? null : String(r.last_error),
        sendNonce: r.send_nonce === null || r.send_nonce === undefined ? null : Number(r.send_nonce),
        recordedAt: Number(r.recorded_at_ms),
        updatedAt: Number(r.updated_at_ms),
    };
}

const ROW_COLUMNS = `*, (EXTRACT(EPOCH FROM recorded_at) * 1000)::bigint AS recorded_at_ms,
       (EXTRACT(EPOCH FROM updated_at) * 1000)::bigint AS updated_at_ms`;
const SELECT_ROW = `SELECT ${ROW_COLUMNS} FROM prizerail_winners`;

export class PrizerailStore {
    private readonly pool: Pool;

    constructor(databaseUrl: string) {
        this.pool = new Pool({
            connectionString: databaseUrl,
            max: 5,
            connectionTimeoutMillis: 10_000,
            idleTimeoutMillis: 30_000,
            statement_timeout: 15_000,
        });
        // An idle-client error with no listener would crash the process.
        this.pool.on('error', (err) => {
            console.error(`[prizerail-store] idle client error: ${err?.message ?? err}`);
        });
    }

    async applySchema(): Promise<void> {
        await this.pool.query(PRIZERAIL_SCHEMA_SQL);
    }

    async close(): Promise<void> {
        await this.pool.end();
    }

    // ── entrant map ─────────────────────────────────────────────────────

    async rememberEntrant(campaign: string, entrantId: string, wallet: string): Promise<void> {
        await this.pool.query(
            `INSERT INTO prizerail_entrants (campaign, entrant_id, wallet)
             VALUES ($1, $2, $3)
             ON CONFLICT (campaign, entrant_id) DO NOTHING`,
            [campaign, entrantId, wallet.toLowerCase()],
        );
    }

    async resolveEntrants(campaign: string, entrantIds: readonly string[]): Promise<Record<string, string | null>> {
        if (entrantIds.length === 0) return {};
        const res = await this.pool.query<{ entrant_id: string; wallet: string }>(
            `SELECT entrant_id, wallet FROM prizerail_entrants
             WHERE campaign = $1 AND entrant_id = ANY($2::text[])`,
            [campaign, [...entrantIds]],
        );
        const found = new Map(res.rows.map((r) => [r.entrant_id, r.wallet]));
        return Object.fromEntries(entrantIds.map((id) => [id, found.get(id) ?? null]));
    }

    // ── winners ─────────────────────────────────────────────────────────

    /**
     * Insert a winner once; on later sightings refresh the drawing status,
     * fill a wallet that was unresolved before, and — while nothing has
     * been sent — take the amount Prizerail now reports, so a late-resolved
     * or approved row is paid what Prizerail says, not what it said first.
     * Terminal payout states (paying/paid/manual/failed) are never reopened
     * or re-priced by a re-scan. Prizerail's release gate (publicity, funding
     * transfer) is refreshed on every sighting until something has been sent.
     */
    async upsertWinner(campaign: string, r: WinnerRecord, decision: PayoutDecision): Promise<UpsertResult> {
        const res = await this.pool.query<RawRow>(
            `INSERT INTO prizerail_winners (
                campaign, drawing_id, position, drawing_number, drawing_kind, drawing_status,
                draw_at, entrant_id, wallet, amount_cents, held_for_manual_payout,
                payout_status, hold_reason, recorded_at,
                publicity_required, publicity_status, publicity_url,
                funding_kind, funding_status, funding_tx_hash, release_blocked, release_checked_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, to_timestamp($14 / 1000.0),
                       $15,$16,$17,$18,$19,$20,$21, now())
             ON CONFLICT (campaign, drawing_id, position) DO UPDATE SET
                drawing_status = EXCLUDED.drawing_status,
                wallet = COALESCE(prizerail_winners.wallet, EXCLUDED.wallet),
                held_for_manual_payout = prizerail_winners.held_for_manual_payout OR EXCLUDED.held_for_manual_payout,
                publicity_required = EXCLUDED.publicity_required,
                publicity_status = EXCLUDED.publicity_status,
                publicity_url = EXCLUDED.publicity_url,
                funding_kind = EXCLUDED.funding_kind,
                funding_status = EXCLUDED.funding_status,
                funding_tx_hash = EXCLUDED.funding_tx_hash,
                release_blocked = CASE
                    WHEN prizerail_winners.payout_status IN ('pending', 'held', 'unresolved_entrant')
                        THEN EXCLUDED.release_blocked
                    ELSE prizerail_winners.release_blocked END,
                -- due while released and untold; dropped again if Prizerail re-blocks it
                release_alert_due = CASE
                    WHEN prizerail_winners.payout_status IN ('pending', 'held', 'unresolved_entrant')
                        THEN (prizerail_winners.release_alert_due OR prizerail_winners.release_blocked IS NOT NULL)
                             AND EXCLUDED.release_blocked IS NULL
                    ELSE prizerail_winners.release_alert_due END,
                release_checked_at = now(),
                amount_cents = CASE
                    WHEN prizerail_winners.payout_status IN ('pending', 'held', 'unresolved_entrant')
                        THEN EXCLUDED.amount_cents
                    ELSE prizerail_winners.amount_cents END,
                payout_status = CASE
                    -- a wallet turned up for a previously unresolved entrant
                    WHEN prizerail_winners.payout_status = 'unresolved_entrant' AND EXCLUDED.wallet IS NOT NULL
                        THEN EXCLUDED.payout_status
                    -- the amount changed before we paid (a late Prizerail hold
                    -- is covered by release_blocked, not by 'held')
                    WHEN prizerail_winners.payout_status = 'pending'
                         AND EXCLUDED.amount_cents <> prizerail_winners.amount_cents
                        THEN 'held'
                    ELSE prizerail_winners.payout_status END,
                hold_reason = CASE
                    WHEN prizerail_winners.payout_status = 'unresolved_entrant' AND EXCLUDED.wallet IS NOT NULL
                        THEN EXCLUDED.hold_reason
                    WHEN prizerail_winners.payout_status = 'pending' AND EXCLUDED.amount_cents <> prizerail_winners.amount_cents
                        THEN 'amount changed after first sighting: ' || prizerail_winners.amount_cents || 'c → ' || EXCLUDED.amount_cents || 'c'
                    WHEN prizerail_winners.payout_status = 'held' AND EXCLUDED.amount_cents <> prizerail_winners.amount_cents
                        THEN COALESCE(prizerail_winners.hold_reason || '; ', '') || 'amount changed while held: '
                             || prizerail_winners.amount_cents || 'c → ' || EXCLUDED.amount_cents || 'c'
                    ELSE prizerail_winners.hold_reason END,
                updated_at = now()
             -- xmax = 0 is true only for a freshly inserted row (no prior version);
             -- an ON CONFLICT update leaves the old tuple's xmax set.
             RETURNING (xmax = 0) AS inserted, alerted, payout_status, release_blocked, release_alert_due`,
            [
                campaign, r.drawingId, r.position, r.drawingNumber, r.drawingKind, r.drawingStatus,
                r.drawAt, r.entrantId, r.wallet?.toLowerCase() ?? null, r.amountCents, r.heldForManualPayout,
                decision.status, decision.reason, r.recordedAt,
                r.publicityRequired, r.publicityStatus, r.publicityUrl,
                r.fundingKind, r.fundingStatus, r.fundingTxHash, r.releaseBlocked,
            ],
        );
        const row = res.rows[0];
        return {
            inserted: Boolean(row.inserted),
            alerted: Boolean(row.alerted),
            payoutStatus: String(row.payout_status) as PayoutStatus,
            releaseBlocked: text(row.release_blocked),
            releaseAlertDue: Boolean(row.release_alert_due),
        };
    }

    async markReleaseAlerted(campaign: string, drawingId: string, position: number): Promise<void> {
        await this.pool.query(
            `UPDATE prizerail_winners SET release_alert_due = false, updated_at = now()
             WHERE campaign = $1 AND drawing_id = $2 AND position = $3`,
            [campaign, drawingId, position],
        );
    }

    async getWinner(campaign: string, drawingId: string, position: number): Promise<WinnerRow | null> {
        const res = await this.pool.query<RawRow>(
            `${SELECT_ROW} WHERE campaign = $1 AND drawing_id = $2 AND position = $3`,
            [campaign, drawingId, position],
        );
        return res.rows[0] ? toRow(res.rows[0]) : null;
    }

    async markAlerted(campaign: string, records: readonly { drawingId: string; position: number }[]): Promise<void> {
        for (const r of records) {
            await this.pool.query(
                `UPDATE prizerail_winners SET alerted = true, updated_at = now()
                 WHERE campaign = $1 AND drawing_id = $2 AND position = $3`,
                [campaign, r.drawingId, r.position],
            );
        }
    }

    async listPayable(campaign: string, limit: number): Promise<WinnerRow[]> {
        const res = await this.pool.query<RawRow>(
            `${SELECT_ROW}
             WHERE campaign = $1 AND payout_status = 'pending' AND wallet IS NOT NULL
               AND release_blocked IS NULL
             ORDER BY draw_at ASC, position ASC
             LIMIT $2`,
            [campaign, limit],
        );
        return res.rows.map(toRow);
    }

    // ── payout state machine ────────────────────────────────────────────

    /**
     * pending → paying, only if still pending and released by Prizerail.
     * Null means someone else has it, or it is not payable (yet).
     */
    async claimPayout(campaign: string, drawingId: string, position: number): Promise<WinnerRow | null> {
        const res = await this.pool.query<RawRow>(
            `WITH claimed AS (
                UPDATE prizerail_winners
                SET payout_status = 'paying', attempts = attempts + 1, updated_at = now(), send_nonce = NULL, tx_hash = NULL
                WHERE campaign = $1 AND drawing_id = $2 AND position = $3
                  AND payout_status = 'pending' AND wallet IS NOT NULL
                  AND release_blocked IS NULL
                RETURNING *
             )
             SELECT ${ROW_COLUMNS} FROM claimed`,
            [campaign, drawingId, position],
        );
        return res.rows[0] ? toRow(res.rows[0]) : null;
    }

    /** Rows claimed longer ago than `olderThanMs` that are still 'paying'. */
    async listStalePaying(campaign: string, olderThanMs: number, limit: number): Promise<WinnerRow[]> {
        const res = await this.pool.query<RawRow>(
            `${SELECT_ROW}
             WHERE campaign = $1 AND payout_status = 'paying'
               AND updated_at < now() - ($2::bigint * interval '1 millisecond')
             ORDER BY updated_at ASC
             LIMIT $3`,
            [campaign, olderThanMs, limit],
        );
        return res.rows.map(toRow);
    }

    async recordSendNonce(campaign: string, drawingId: string, position: number, nonce: number): Promise<void> {
        await this.pool.query(
            `UPDATE prizerail_winners SET send_nonce = $4
             WHERE campaign = $1 AND drawing_id = $2 AND position = $3 AND payout_status = 'paying'`,
            [campaign, drawingId, position, nonce],
        );
    }

    /** paying → pending, for a transient problem (no funds yet, RPC down). */
    async releaseClaim(campaign: string, drawingId: string, position: number, reason: string): Promise<void> {
        await this.setStatus(campaign, drawingId, position, 'paying', 'pending', { last_error: reason, send_nonce: null, tx_hash: null });
    }

    async recordTxHash(campaign: string, drawingId: string, position: number, txHash: string): Promise<void> {
        await this.pool.query(
            `UPDATE prizerail_winners SET tx_hash = $4, updated_at = now()
             WHERE campaign = $1 AND drawing_id = $2 AND position = $3 AND payout_status = 'paying'`,
            [campaign, drawingId, position, txHash],
        );
    }

    async markPaid(campaign: string, drawingId: string, position: number, txHash: string): Promise<void> {
        await this.setStatus(campaign, drawingId, position, 'paying', 'paid', {
            tx_hash: txHash,
            paid_at: new Date().toISOString(),
            last_error: null,
        });
    }

    /** Sent (or possibly sent) but not confirmed: a human checks the chain. */
    async markManual(campaign: string, drawingId: string, position: number, reason: string): Promise<void> {
        await this.setStatus(campaign, drawingId, position, 'paying', 'manual', { last_error: reason });
    }

    /** Never sent (presim or send failed). Not retried automatically. */
    async markFailed(campaign: string, drawingId: string, position: number, reason: string): Promise<void> {
        await this.setStatus(campaign, drawingId, position, 'paying', 'failed', { last_error: reason });
    }

    // ── operator moves (scripts/prizerail-payout) ───────────────────────
    // Each returns false when the row is no longer in the expected status.

    /** Rows a human has to act on, oldest first. */
    async listNeedsAttention(campaign: string, limit: number): Promise<WinnerRow[]> {
        const res = await this.pool.query<RawRow>(
            `${SELECT_ROW}
             WHERE campaign = $1 AND (
                    payout_status IN ('held', 'manual', 'failed', 'unresolved_entrant')
                    OR (payout_status = 'pending' AND release_blocked IS NOT NULL))
             ORDER BY draw_at ASC, position ASC
             LIMIT $2`,
            [campaign, limit],
        );
        return res.rows.map(toRow);
    }

    /** Other rows already recorded as paid by this transfer. */
    async findPaidByTxHash(campaign: string, txHash: string): Promise<WinnerRow[]> {
        const res = await this.pool.query<RawRow>(
            `${SELECT_ROW} WHERE campaign = $1 AND lower(tx_hash) = lower($2) AND payout_status = 'paid'`,
            [campaign, txHash],
        );
        return res.rows.map(toRow);
    }

    /** held → pending: the payout worker pays it on the next scan. */
    async approveHeld(campaign: string, drawingId: string, position: number, note: string): Promise<boolean> {
        return this.setStatus(campaign, drawingId, position, 'held', 'pending', { last_error: note });
    }

    /** failed → pending. Only for rows that were never broadcast. */
    async retryFailed(campaign: string, drawingId: string, position: number, note: string): Promise<boolean> {
        return this.setStatus(campaign, drawingId, position, 'failed', 'pending', {
            last_error: note,
            send_nonce: null,
            tx_hash: null,
        });
    }

    /** held | manual | failed → paid, for a transfer verified on-chain. */
    async markPaidByHand(
        campaign: string,
        drawingId: string,
        position: number,
        from: PayoutStatus,
        txHash: string,
        note: string,
    ): Promise<boolean> {
        return this.setStatus(campaign, drawingId, position, from, 'paid', {
            tx_hash: txHash,
            paid_at: new Date().toISOString(),
            last_error: note,
        });
    }

    private async setStatus(
        campaign: string,
        drawingId: string,
        position: number,
        from: PayoutStatus,
        to: PayoutStatus,
        extra: Record<string, string | number | null>,
    ): Promise<boolean> {
        const params: unknown[] = [campaign, drawingId, position, to, from];
        const assigns = Object.entries(extra).map(([col, value]) => {
            params.push(value);
            return `${col} = $${params.length}`;
        });
        const res = await this.pool.query(
            `UPDATE prizerail_winners
             SET payout_status = $4, updated_at = now()${assigns.length ? `, ${assigns.join(', ')}` : ''}
             WHERE campaign = $1 AND drawing_id = $2 AND position = $3 AND payout_status = $5`,
            params,
        );
        return res.rowCount === 1;
    }

    // ── drawings ────────────────────────────────────────────────────────

    async isDrawingDone(campaign: string, drawingId: string): Promise<boolean> {
        const res = await this.pool.query(
            `SELECT 1 FROM prizerail_drawings_done WHERE campaign = $1 AND drawing_id = $2`,
            [campaign, drawingId],
        );
        return (res.rowCount ?? 0) > 0;
    }

    async markDrawingDone(campaign: string, drawingId: string): Promise<void> {
        await this.pool.query(
            `INSERT INTO prizerail_drawings_done (campaign, drawing_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING`,
            [campaign, drawingId],
        );
    }

    /** Test helper: wipe one campaign's rows. */
    // ── per-order entry ledger ──────────────────────────────────────────

    /**
     * Record that an order's entries are about to be sent. First sight
     * inserts 'pending'; a retry bumps attempts and moves the row back to
     * 'pending'. A row already counted stays counted.
     */
    async recordEntryAttempt(a: EntryAttempt): Promise<void> {
        await this.pool.query(
            `INSERT INTO prizerail_entries (campaign, order_id, entrant_id, wallet, entries, event_id, status, attempts)
             VALUES ($1, $2, $3, $4, $5, $6, 'pending', 1)
             ON CONFLICT (campaign, order_id) DO UPDATE SET
                 attempts   = prizerail_entries.attempts + 1,
                 status     = CASE WHEN prizerail_entries.status IN ('counted', 'duplicate')
                                   THEN prizerail_entries.status ELSE 'pending' END,
                 updated_at = now()`,
            [a.campaign, a.orderId, a.entrantId, a.wallet.toLowerCase(), a.entries, a.eventId],
        );
    }

    async recordEntryOutcome(campaign: string, orderId: string, outcome: EntryOutcome): Promise<void> {
        const counted = 'drawingId' in outcome;
        const drawingId = 'drawingId' in outcome ? outcome.drawingId : null;
        const error = 'error' in outcome ? truncateError(outcome.error) : null;
        await this.pool.query(
            `UPDATE prizerail_entries SET
                 status     = $3,
                 drawing_id = COALESCE($4, drawing_id),
                 last_error = CASE WHEN $5::text IS NULL THEN last_error ELSE $5 END,
                 updated_at = now()
             WHERE campaign = $1 AND order_id = $2
               -- a late failure must never undo a counted row
               AND ($6::boolean OR status NOT IN ('counted', 'duplicate'))`,
            [
                campaign,
                orderId,
                outcome.status,
                drawingId,
                error,
                counted,
            ],
        );
    }

    /**
     * Backfill one order whose job gave up before this table existed. Never
     * overwrites a row the worker already wrote.
     */
    async backfillFailedEntry(a: EntryAttempt, attempts: number, error: string): Promise<boolean> {
        const res = await this.pool.query(
            `INSERT INTO prizerail_entries (campaign, order_id, entrant_id, wallet, entries, event_id, status, attempts, last_error)
             VALUES ($1, $2, $3, $4, $5, $6, 'failed', $7, $8)
             ON CONFLICT (campaign, order_id) DO NOTHING`,
            [a.campaign, a.orderId, a.entrantId, a.wallet.toLowerCase(), a.entries, a.eventId, attempts, truncateError(error)],
        );
        return (res.rowCount ?? 0) > 0;
    }

    async listEntries(campaign: string, statuses: readonly EntryStatus[]): Promise<EntryRow[]> {
        const res = await this.pool.query(
            `SELECT * FROM prizerail_entries
             WHERE campaign = $1 AND status = ANY($2::text[])
             ORDER BY created_at`,
            [campaign, [...statuses]],
        );
        return res.rows.map((r: RawRow) => ({
            campaign: String(r.campaign),
            orderId: String(r.order_id),
            entrantId: String(r.entrant_id),
            wallet: String(r.wallet),
            entries: Number(r.entries),
            eventId: String(r.event_id),
            status: String(r.status) as EntryStatus,
            attempts: Number(r.attempts),
            lastError: text(r.last_error),
            drawingId: text(r.drawing_id),
            createdAt: new Date(r.created_at as string).toISOString(),
            updatedAt: new Date(r.updated_at as string).toISOString(),
        }));
    }

    async deleteCampaign(campaign: string): Promise<void> {
        await this.pool.query(`DELETE FROM prizerail_entries WHERE campaign = $1`, [campaign]);
        await this.pool.query(`DELETE FROM prizerail_winners WHERE campaign = $1`, [campaign]);
        await this.pool.query(`DELETE FROM prizerail_entrants WHERE campaign = $1`, [campaign]);
        await this.pool.query(`DELETE FROM prizerail_drawings_done WHERE campaign = $1`, [campaign]);
    }
}
