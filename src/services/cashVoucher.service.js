/*
  Cash vouchers. A day can hold any number of them, each a Payment or a Receipt.

  Each one is edited as a draft. Push turns every line into a contra_vouchers row
  sharing one club_group_id, so the existing push worker sends Tally a single
  voucher and the usual read-back confirms it. The voucher's status is read from
  those rows; only a draft or a FAILED voucher can be edited.
*/
import { randomUUID } from "node:crypto";
import { DB_SCHEMA } from "../config/db.js";
import { CASH_LEDGER, validateDraft, voucherState } from "./cashVoucherRules.js";

const DRAFTS = `${DB_SCHEMA}.cash_payment_vouchers`;
const ROWS = `${DB_SCHEMA}.contra_vouchers`;
const COLUMNS = `id, voucher_type, account, to_char(voucher_date, 'YYYY-MM-DD') AS date, lines, narration, version, updated_at`;

const fail = (status, message) => Object.assign(new Error(message), { status });
const CHANGED = "This voucher was changed somewhere else. Reload it before saving.";
const ALREADY = "This voucher is already in Tally or on its way there.";

// db: a pg pool. enqueue(voucherId): hands one row to the push worker.
export function createCashVoucherService({ db, enqueue }) {
  const liveRows = async (client, ids) => {
    const res = await client.query(
      `SELECT id, cash_voucher_id, status, voucher_number, err_message, tally_response
         FROM ${ROWS}
        WHERE cash_voucher_id = ANY($1::int[]) AND status <> 'CANCELLED'
        ORDER BY id`,
      [ids]
    );
    return res.rows;
  };

  // number: its place among that day's vouchers of the same type ("Payment 2").
  const present = (draft, number, rows) => ({
    id: draft.id,
    date: draft.date,
    type: draft.voucher_type,
    account: draft.account,
    number,
    lines: draft.lines,
    narration: draft.narration,
    version: draft.version,
    updatedAt: draft.updated_at,
    ...voucherState(rows)
  });

  // Always by company as well, so one company cannot reach another's voucher.
  const findDraft = async (client, companyId, id, lock = false) =>
    (await client.query(
      `SELECT ${COLUMNS} FROM ${DRAFTS} WHERE company_id = $1 AND id = $2${lock ? " FOR UPDATE" : ""}`,
      [companyId, id]
    )).rows[0];

  async function list({ companyId, date }) {
    const drafts = (await db.query(
      `SELECT ${COLUMNS} FROM ${DRAFTS} WHERE company_id = $1 AND voucher_date = $2 ORDER BY id`,
      [companyId, date]
    )).rows;
    const rows = drafts.length ? await liveRows(db, drafts.map((d) => d.id)) : [];
    const count = {};
    return drafts.map((d) => {
      count[d.voucher_type] = (count[d.voucher_type] || 0) + 1;
      return present(d, count[d.voucher_type], rows.filter((r) => r.cash_voucher_id === d.id));
    });
  }

  async function get({ companyId, id }) {
    const draft = await findDraft(db, companyId, id);
    if (!draft) throw fail(404, "This voucher no longer exists.");
    return (await list({ companyId, date: draft.date })).find((v) => v.id === draft.id);
  }

  async function transaction(work) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const out = await work(client);
      await client.query("COMMIT");
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Throws when the voucher is past editing; returns its (failed) rows.
  async function editableRows(client, draft) {
    const rows = await liveRows(client, [draft.id]);
    if (!["draft", "failed"].includes(voucherState(rows).status)) throw fail(409, ALREADY);
    return rows;
  }

  // "Cash" or the Tally cash ledger of one of the company's branches.
  async function checkedAccount(companyId, account) {
    const name = String(account || "").trim() || CASH_LEDGER;
    if (name === CASH_LEDGER) return name;
    const known = await db.query(
      `SELECT 1 FROM ${DB_SCHEMA}.branches WHERE company_id = $1 AND tally_cash_ledger = $2 AND is_active`,
      [companyId, name]
    );
    if (!known.rowCount) throw fail(400, "Choose a cash ledger set for one of your branches.");
    return name;
  }

  async function create({ companyId, date, type, account, lines, narration, userId }) {
    const draft = validateDraft({ type, lines, narration });
    if (!draft.ok) throw fail(400, draft.message);
    const ledger = await checkedAccount(companyId, account);
    const inserted = await db.query(
      `INSERT INTO ${DRAFTS} (company_id, voucher_date, voucher_type, lines, narration, updated_by, account)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [companyId, date, draft.type, JSON.stringify(draft.lines), draft.narration, userId, ledger]
    );
    return get({ companyId, id: inserted.rows[0].id });
  }

  // version: the one the caller loaded.
  async function save({ companyId, id, type, account, lines, narration, version, userId }) {
    const draft = validateDraft({ type, lines, narration });
    if (!draft.ok) throw fail(400, draft.message);
    const ledger = account === undefined ? null : await checkedAccount(companyId, account);

    await transaction(async (client) => {
      const current = await findDraft(client, companyId, id, true);
      if (!current) throw fail(404, "This voucher no longer exists.");
      if (current.version !== Number(version)) throw fail(409, CHANGED);
      await editableRows(client, current);
      await client.query(
        `UPDATE ${DRAFTS}
            SET voucher_type = $3, lines = $4, narration = $5, updated_by = $6, account = $7, version = version + 1, updated_at = NOW()
          WHERE company_id = $1 AND id = $2`,
        [companyId, current.id, draft.type, JSON.stringify(draft.lines), draft.narration, userId, ledger || current.account]
      );
    });
    return get({ companyId, id });
  }

  const cancelRows = (client, rows) =>
    client.query(
      `UPDATE ${ROWS} SET status = 'CANCELLED', club_group_id = NULL, updated_at = NOW() WHERE id = ANY($1::int[])`,
      [rows.map((r) => r.id)]
    );

  async function discard({ companyId, id }) {
    await transaction(async (client) => {
      const current = await findDraft(client, companyId, id, true);
      if (!current) return;
      await cancelRows(client, await editableRows(client, current));
      await client.query(`DELETE FROM ${DRAFTS} WHERE id = $1`, [current.id]);
    });
  }

  async function push({ companyId, id, version, userId, companyName, bankLedger }) {
    const ids = await transaction(async (client) => {
      const current = await findDraft(client, companyId, id, true);
      if (!current) throw fail(404, "Save the draft before pushing it.");
      if (current.version !== Number(version)) throw fail(409, CHANGED);
      // The page rules checked bankLedger against the person's branches, so it must be the one used.
      if (bankLedger !== undefined && bankLedger !== current.account) throw fail(409, CHANGED);
      const old = await editableRows(client, current);
      if (!current.lines.length) throw fail(400, "Add at least one entry before pushing.");
      await cancelRows(client, old);

      const group = current.lines.length > 1 ? randomUUID() : null;
      const made = [];
      for (const line of current.lines) {
        const res = await client.query(
          `INSERT INTO ${ROWS}
             (company_id, company_name, voucher_type, voucher_date, party_ledger, bank_ledger,
              amount, narration, status, force_push, user_id, club_group_id, cash_voucher_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',TRUE,$9,$10,$11)
           RETURNING id`,
          [companyId, companyName, current.voucher_type, current.date, line.ledger, current.account || CASH_LEDGER, line.amount,
            line.details || null, userId, group, current.id]
        );
        made.push(res.rows[0].id);
      }
      return made;
    });

    // The worker builds the whole voucher from the first (lowest id) row.
    try {
      await enqueue(ids[0]);
    } catch (err) {
      await db.query(
        `UPDATE ${ROWS} SET status = 'FAILED', err_message = $2, updated_at = NOW() WHERE id = ANY($1::int[])`,
        [ids, `Could not queue the voucher: ${err.message}`]
      );
      throw fail(503, "Could not queue the voucher for Tally. Try again.");
    }
    return get({ companyId, id });
  }

  return { get, list, create, save, discard, push };
}
