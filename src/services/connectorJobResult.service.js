// Shared helper: Tally sets <STATUS>1</STATUS> even when nothing was
// actually created (missing ledger, missing stock item, missing parent
// group, etc). The connector's self-reported job status ("completed")
// can't be trusted on its own — the only reliable signal is the actual
// Tally response XML.
//
// Creates report <CREATED>; alterations report <ALTERED> with CREATED at 0.
// So the check is (CREATED + ALTERED) > 0, with EXCEPTIONS/ERRORS at 0.
// Requiring CREATED > 0 alone graded every alter job as failed even when
// Tally had accepted it.
import { storeLedgerEmbedding } from "./ledgerEmbedding.js";
import { parseLastVoucherId } from "./voucherUpsert.service.js";
import { upsertLedgerFromPush, upsertStockItemFromPush } from "./masterUpsert.service.js";

// The master upsert is a convenience on top of the status update: if it fails
// (bad data, missing column) it must not roll back the result transaction and
// leave the connector job stuck. A savepoint keeps the failure local.
async function upsertMasterSafely(client, label, fn) {
  await client.query("SAVEPOINT master_upsert");
  try {
    const result = await fn();
    await client.query("RELEASE SAVEPOINT master_upsert");
    return result;
  } catch (err) {
    await client.query("ROLLBACK TO SAVEPOINT master_upsert");
    console.error(`⚠️ Could not write ${label} to synced table (next sync will fix it):`, err.message);
    return null;
  }
}

function resolveTallyOutcome(responseXml, connectorError = null) {
  let finalStatus = "failed";
  let errorMessage = null;

  // No Tally response at all (Tally unreachable, connector timeout, job
  // went stale) — surface the connector's own reason instead of the
  // generic "Tally import failed".
  if (!responseXml) {
    return {
      finalStatus: "failed",
      errorMessage: connectorError || "No response received from Tally"
    };
  }

  try {
    const xml = responseXml || "";

    const created = parseInt(xml.match(/<CREATED>(\d+)<\/CREATED>/)?.[1] || "0");
    const altered = parseInt(xml.match(/<ALTERED>(\d+)<\/ALTERED>/)?.[1] || "0");
    const exceptions = parseInt(xml.match(/<EXCEPTIONS>(\d+)<\/EXCEPTIONS>/)?.[1] || "0");
    const errors = parseInt(xml.match(/<ERRORS>(\d+)<\/ERRORS>/)?.[1] || "0");
    const lineError = xml.match(/<LINEERROR>([\s\S]*?)<\/LINEERROR>/)?.[1] || null;

    if ((created + altered) > 0 && exceptions === 0 && errors === 0) {
      finalStatus = "success";
      errorMessage = null;
    } else {
      finalStatus = "failed";
      errorMessage = lineError?.trim() || connectorError || "Tally import failed";
    }
  } catch (e) {
    console.error("Error parsing Tally response:", e.message);
    finalStatus = "failed";
    errorMessage = e.message;
  }

  return { finalStatus, errorMessage };
}

// Tally's signature for "this voucher already exists, skipped" — no
// created/altered, no genuine errors, but exceptions > 0 and no LINEERROR
// text explaining why. resolveTallyOutcome() above classifies this as a
// generic "failed", which sends the user into a pointless retry loop.
// Kept as a separate check (rather than folded into resolveTallyOutcome)
// so only the sales_invoice case below opts into this distinct status —
// every other job type (ledger, stock_item, bank, etc.) keeps its exact
// current success/failed behavior.
function isPossibleDuplicateVoucher(responseXml) {
  const xml = responseXml || "";
  const created = parseInt(xml.match(/<CREATED>(\d+)<\/CREATED>/)?.[1] || "0");
  const altered = parseInt(xml.match(/<ALTERED>(\d+)<\/ALTERED>/)?.[1] || "0");
  const exceptions = parseInt(xml.match(/<EXCEPTIONS>(\d+)<\/EXCEPTIONS>/)?.[1] || "0");
  const errors = parseInt(xml.match(/<ERRORS>(\d+)<\/ERRORS>/)?.[1] || "0");
  const lineError = xml.match(/<LINEERROR>([\s\S]*?)<\/LINEERROR>/)?.[1] || null;

  return created === 0 && altered === 0 && errors === 0 && exceptions > 0 && !lineError;
}

// Tally rejects a voucher that names a master it doesn't have with a
// LINEERROR like "Stock Item 'X' does not exist!" / "Ledger 'X' does not
// exist!". That isn't a generic failure — it's the same "missing master"
// case the purchase worker's own validation reports (our cached stock /
// ledger lists can be stale), so it is reported in the same shape and
// lands in the Missing screen, where the item/ledger can be created and
// the invoice retried.
function decodeXmlText(text) {
  return String(text || "")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

// Used by both purchase_invoice and sales_invoice — sales hits this when the
// synced ledger cache (all_ledger_details) still lists a customer that the
// target Tally company no longer has, so pre-push validation passes and only
// Tally itself catches it. `table` is a fixed literal from the callers below.
async function classifyMissingMasterFromTally(client, responseXml, invoiceId, table = "invoice_extractions") {
  const lineError = (responseXml || "").match(/<LINEERROR>([\s\S]*?)<\/LINEERROR>/)?.[1];
  if (!lineError) return null;

  const message = decodeXmlText(lineError);
  // Greedy capture: item names can themselves contain apostrophes
  // (e.g. "4'TH GEAR COUNTER SHAFT").
  const stockItem = message.match(/^Stock Item '(.*)' does not exist/i)?.[1];
  const ledger = message.match(/^Ledger '(.*)' does not exist/i)?.[1];
  if (!stockItem && !ledger) return null;

  const invoiceResult = await client.query(
    `SELECT raw_json FROM app_test.${table} WHERE id = $1`,
    [invoiceId]
  );
  const raw = invoiceResult.rows[0]?.raw_json;
  const invoice = typeof raw === "string" ? JSON.parse(raw) : raw || {};

  if (stockItem) {
    const line = (invoice.line_items || []).find(
      (item) => String(item.item_name || item.stock_name || item.name || "").trim() === stockItem.trim()
    );
    // Purchase lines carry `unit`; sales lines carry unit_of_measure /
    // type_of_supply (same shape validateSalesInvoice() stores).
    const unit = String(line?.unit || line?.unit_of_measure || "").trim();
    const typeOfSupply = String(line?.type_of_supply || "").trim();
    const details = unit || typeOfSupply
      ? { [stockItem]: { unit_of_measure: unit, ...(typeOfSupply ? { type_of_supply: typeOfSupply } : {}) } }
      : {};

    return {
      syncStatus: "stock_missing",
      errorMessage: JSON.stringify({
        message: `Tally: ${message}`,
        missing_ledgers: [],
        missing_stock_items: [stockItem],
        missing_stock_item_details: details
      })
    };
  }

  const partyName = String(invoice.vendor_name || invoice.party_ledger || invoice.customer_name || "").trim();
  return {
    syncStatus: "ledger_missing",
    errorMessage: JSON.stringify({
      message: `Tally: ${message}`,
      missing_ledgers: [
        { field: ledger.trim() === partyName ? "party_ledger" : "tally_ledger", ledger }
      ],
      missing_stock_items: [],
      missing_stock_item_details: {}
    })
  };
}

export async function processConnectorJobResult(client, job) {
  try {
    const { id, job_type, status, response_xml, result, payload } = job;

    // Connector-side failure reason, used when there is no Tally response
    // XML to parse (or the XML carries no LINEERROR text).
    const connectorError =
      result?.line_error || result?.error || job.error_message || null;

    console.log(
      `Processing connector job result: job_id=${id}, job_type=${job_type}, status=${status}`
    );

    switch (job_type) {
      case "ledger": {
        const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        await client.query(
          `
          UPDATE app_test.push_ledger
          SET
            status = $1,
            tally_response = $2,
            error_message = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [finalStatus, response_xml || null, errorMessage, payload.ledger_id]
        );

        console.log(`✅ Ledger ${payload.ledger_id} marked ${finalStatus}`);

        // Created in Tally: make it visible in the synced ledger table right
        // away so it stops counting as missing without a full sync.
        if (finalStatus === "success") {
          await upsertMasterSafely(client, `ledger ${payload.ledger_id}`, () =>
            upsertLedgerFromPush(client, payload.ledger_id)
          );
        }
        break;
      }

      case "sales_invoice": {
        let { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        if (finalStatus === "failed" && isPossibleDuplicateVoucher(response_xml)) {
          finalStatus = "possible_duplicate";
          errorMessage =
            "Tally reports this voucher may already exist (no line error returned) — verify in Tally before retrying.";
        }

        if (finalStatus === "failed") {
          const missing = await classifyMissingMasterFromTally(
            client,
            response_xml,
            payload.invoice_id,
            "sales_invoice_extractions"
          );
          if (missing) {
            finalStatus = missing.syncStatus;
            errorMessage = missing.errorMessage;
          }
        }

        await client.query(
          `
          UPDATE app_test.sales_invoice_extractions
          SET
            sync_status = $1,
            tally_response = $2,
            error_message = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [finalStatus, response_xml || null, errorMessage, payload.invoice_id]
        );

        // "Send to Tally and print" (manual Create screen only — print_requested
        // is never set by bulk uploads): remember Tally's LASTVCHID so the
        // finalize worker can read the voucher back. connector.routes.js
        // enqueues that worker after this transaction commits.
        if (finalStatus === "success") {
          // An alter leaves the voucher's master id unchanged, so Tally may not
          // return a new LASTVCHID; fall back to the one already stored.
          const altered = await client.query(
            `
            UPDATE app_test.sales_invoice_extractions
            SET tally_alter_pending = FALSE
            WHERE id = $1 AND tally_alter_pending = TRUE
            RETURNING tally_master_id
            `,
            [payload.invoice_id]
          );
          const lastVchId =
            parseLastVoucherId(response_xml) || altered.rows[0]?.tally_master_id || null;
          if (lastVchId) {
            // Every successful push keeps its voucher ID: the post-invoice
            // refresh job reads the voucher back with it to update balances.
            await client.query(
              `UPDATE app_test.sales_invoice_extractions SET tally_master_id = $1 WHERE id = $2`,
              [lastVchId, payload.invoice_id]
            );
            await client.query(
              `
              UPDATE app_test.sales_invoice_extractions
              SET print_status = 'fetching', print_error = NULL
              WHERE id = $1 AND print_requested = TRUE
              `,
              [payload.invoice_id]
            );
          } else {
            await client.query(
              `
              UPDATE app_test.sales_invoice_extractions
              SET print_status = 'failed',
                  print_error = 'Tally did not return a voucher ID for this invoice'
              WHERE id = $1 AND print_requested = TRUE
              `,
              [payload.invoice_id]
            );
          }
        }

        console.log(`✅ Sales Invoice ${payload.invoice_id} marked ${finalStatus}`);
        break;
      }

      case "purchase_invoice": {
        let { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        if (finalStatus === "failed" && isPossibleDuplicateVoucher(response_xml)) {
          finalStatus = "possible_duplicate";
          errorMessage =
            "Tally reports this voucher may already exist (no line error returned) — verify in Tally before retrying.";
        }

        if (finalStatus === "failed") {
          const missing = await classifyMissingMasterFromTally(client, response_xml, payload.invoice_id);
          if (missing) {
            finalStatus = missing.syncStatus;
            errorMessage = missing.errorMessage;
          }
        }

        await client.query(
          `UPDATE app_test.invoice_extractions
          SET
            sync_status = $1,
            tally_response = $2,
            error_message = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [finalStatus, response_xml || null, errorMessage, payload.invoice_id]
        );

        // Kept so the post-invoice refresh job can read the voucher back.
        if (finalStatus === "success") {
          const lastVchId = parseLastVoucherId(response_xml);
          if (lastVchId) {
            await client.query(
              `UPDATE app_test.invoice_extractions SET tally_master_id = $1 WHERE id = $2`,
              [lastVchId, payload.invoice_id]
            );
          }
        }

        console.log(`✅ Purchase Invoice ${payload.invoice_id} marked ${finalStatus}`);
        break;
      }

      case "stock_item": {
        const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        await client.query(
          `
          UPDATE app_test.push_stock_item
          SET
            status = $1,
            tally_response = $2,
            last_error = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [finalStatus, response_xml || null, errorMessage, payload.stock_item_id]
        );

        console.log(`✅ Stock Item ${payload.stock_item_id} marked ${finalStatus}`);

        // Same as ledgers: write it to stock_group_summary on the create
        // result itself, not after the optional opening-stock alter job.
        if (finalStatus === "success") {
          await upsertMasterSafely(client, `stock item ${payload.stock_item_id}`, () =>
            upsertStockItemFromPush(client, payload.stock_item_id)
          );
        }
        break;
      }

      case "bank": {
        const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        await client.query(
          `
          UPDATE app_test.push_bank
          SET
            sync_status = $1,
            tally_response = $2,
            error_message = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [finalStatus, response_xml || null, errorMessage, payload.bank_id]
        );

        console.log(`✅ Bank ${payload.bank_id} marked ${finalStatus}`);
        break;
      }

      case "odbank": {
        const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        await client.query(
          `
          UPDATE app_test.bank_od_accounts
          SET
            sync_status = $1,
            tally_response = $2,
            error_message = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [finalStatus, response_xml || null, errorMessage, payload.odbank_id]
        );

        console.log(`✅ OD/OC Bank ${payload.odbank_id} marked ${finalStatus}`);
        break;
      }

      case "alter_stock_item": {
        const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        // ✅ FIXED: was UPDATE app_test.alter_stock_item.
        // payload.alter_stock_item_id is a push_stock_item.id — the opening
        // stock worker reads and writes push_stock_item, so the result must
        // land on the same row. Pointing at a different table meant either a
        // thrown error (rolling back the whole result transaction and leaving
        // the connector job stuck) or an update to an unrelated row.
        //
        // ⚠️ NOTE: this shares push_stock_item.status with the create flow.
        // A failed opening push will leave the row at 'failed' even though
        // the item itself was created fine — check tally_response to see
        // which stage failed. Splitting the column is the real fix.
        await client.query(
          `
          UPDATE app_test.push_stock_item
          SET
            status = $1,
            tally_response = $2,
            last_error = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [finalStatus, response_xml || null, errorMessage, payload.alter_stock_item_id]
        );

        console.log(
          `✅ Opening stock for item ${payload.alter_stock_item_id} marked ${finalStatus}`
        );
        break;
      }

      case "voucher": {
  const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

  // Tally saying "success" is not enough: the voucher is only SUCCESS once it
  // has been read back from Tally and its voucher number saved
  // (bankVoucherConfirm.service.js, chained from connector.routes.js after
  // this commits). Until then the rows stay PENDING_CONNECTOR. No voucher ID
  // in the reply means nothing can be confirmed, so it is FAILED right away
  // and the user can re-push.
  let confirmedByTally = finalStatus === "success";
  let failMessage = errorMessage;
  if (confirmedByTally && !parseLastVoucherId(response_xml)) {
    confirmedByTally = false;
    failMessage = "Tally did not return a voucher ID, so the voucher could not be confirmed. Check Tally, then re-push.";
  }

  await client.query(
    `
    UPDATE app_test.contra_vouchers
    SET
      status = $1,
      tally_response = $2,
      err_message = $3,
      duplicate_message = NULL,
      updated_at = NOW()
    WHERE id = ANY($4::int[])
    `,
    [
      confirmedByTally ? "PENDING_CONNECTOR" : "FAILED",
      response_xml || null,
      confirmedByTally ? null : failMessage,
      // A clubbed voucher backs several rows — all of them settle together.
      Array.isArray(payload.voucher_ids) ? payload.voucher_ids : [payload.voucher_id]
    ]
  );

  // A failed push of a Manual / Manual Override type (whose number the app
  // assigned) may have been rejected for a duplicate voucher number — someone
  // entered that number in Tally after we read it. Drop the saved number so the
  // re-push reads Tally's numbers again and takes the next free one.
  if (!confirmedByTally) {
    await client.query(
      `
      UPDATE app_test.contra_vouchers cv
      SET voucher_number = NULL
      FROM app_test.voucher_types vt
      WHERE cv.id = ANY($1::int[])
        AND cv.voucher_type_name IS NOT NULL
        AND vt.company_id = cv.company_id
        AND LOWER(TRIM(vt.name)) = LOWER(TRIM(cv.voucher_type_name))
        AND vt.numbering_method IS NOT NULL
        AND LOWER(TRIM(vt.numbering_method)) <> 'automatic'
      `,
      [Array.isArray(payload.voucher_ids) ? payload.voucher_ids : [payload.voucher_id]]
    );
  }

  console.log(`✅ Voucher ${payload.voucher_id} ${confirmedByTally ? "accepted by Tally, awaiting confirmation" : "FAILED"}`);

  break;
}

      case "journal_voucher": {
        const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        await client.query(
          `
          UPDATE app_test.push_journal_vouchers
          SET
            status = $1,
            tally_response = $2,
            error_message = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [
            finalStatus === "success" ? "success" : "failed",
            response_xml || null,
            // LINEERROR text arrives XML-escaped (&apos; etc.) — decode it
            // so the user sees "Ledger 'Rent' does not exist!".
            finalStatus === "success" ? null : decodeXmlText(errorMessage),
            payload.voucher_id
          ]
        );

        console.log(`✅ Journal voucher ${payload.voucher_id} marked ${finalStatus.toUpperCase()}`);

        break;
      }

      case "stock_journal": {
        const { finalStatus, errorMessage } = resolveTallyOutcome(response_xml, connectorError);

        await client.query(
          `
          UPDATE app_test.push_stock_journals
          SET
            status = $1,
            tally_response = $2,
            error_message = $3,
            updated_at = NOW()
          WHERE id = $4
          `,
          [
            finalStatus === "success" ? "success" : "failed",
            response_xml || null,
            // LINEERROR text arrives XML-escaped (&apos; etc.) — decode it
            // so the user sees "Ledger 'Rent' does not exist!".
            finalStatus === "success" ? null : decodeXmlText(errorMessage),
            payload.stock_journal_id
          ]
        );

        console.log(`✅ Stoke journal ${payload.stock_journal_id} marked ${finalStatus.toUpperCase()}`);

        break;
      }

      default:
        console.log(
          `ℹ️ CONNECTOR JOB RESULT: no handler for job_type "${job_type}", skipped business record sync`,
          { jobId: id }
        );
    }

  } catch (err) {
    console.error(
      "❌ Error processing connector job result:",
      err.message
    );
    throw err;
  }
}

// Called when a connector job dies without a result (never claimed, or
// claimed and timed out). Without this, only connector_jobs was marked
// failed and the business row (e.g. invoice_extractions) stayed 'pending'
// forever.
export async function failConnectorJobBusinessRecord(client, job, message) {
  try {
    await processConnectorJobResult(client, {
      id: job.id,
      job_type: job.job_type,
      status: "failed",
      response_xml: null,
      result: { error: message },
      error_message: message,
      payload: job.payload
    });
  } catch (err) {
    console.error(
      `❌ Failed to propagate connector job ${job.id} failure to its record:`,
      err.message
    );
  }
}
