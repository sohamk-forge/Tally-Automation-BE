// Runs against the database in .env without leaving anything behind: each test
// copies the tables it needs into a throwaway schema, applies the migration
// there, and rolls the whole transaction back.
import "dotenv/config";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import knexLib from "knex";
import knexConfig from "../../knexfile.js";

const SCHEMA = "stockmap_test";
process.env.DB_SCHEMA = SCHEMA; // read by config/db.js on import
const migration = await import("../../migrations_v2/20261224000000_add_stock_mapping.js");

const knex = knexLib(knexConfig.development);
after(() => knex.destroy());

const TABLES = ["stock_group_summary", "vehicle_models", "accessories", "vehicle_prices", "stock_godown_balance", "branches", "member_roles"];
const ROLLBACK = new Error("rollback");

async function withSchema(run) {
  await knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    await trx.raw(`CREATE SCHEMA ${SCHEMA}`);
    for (const name of TABLES) {
      await trx.raw(`CREATE TABLE ${SCHEMA}.${name} (LIKE app_test.${name} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
    }
    await trx.raw(`CREATE UNIQUE INDEX vehicle_models_name_uq ON ${SCHEMA}.vehicle_models (company_id, lower(name))`);
    await trx.raw(`CREATE UNIQUE INDEX accessories_name_uq ON ${SCHEMA}.accessories (company_id, lower(name))`);
    await migration.up(trx);
    await run(await trx.client.acquireConnection(), trx);
    throw ROLLBACK;
  }).catch((error) => { if (error !== ROLLBACK) throw error; });
}

const COMPANY = 990001;
const insert = async (db, table, row) => {
  const keys = Object.keys(row);
  const { rows } = await db.query(
    `INSERT INTO ${SCHEMA}.${table} (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING *`,
    Object.values(row)
  );
  return rows[0];
};

test("one name can have several colours, a Tally item only one record", async () => {
  await withSchema(async (db) => {
    const model = (color, item) => insert(db, "vehicle_models", { company_id: COMPANY, name: "Chetak", color, tally_item_name: item });
    await model("White", "__test_W");
    await model("Black", "__test_B");
    await assert.rejects(model("Red", "__TEST_w"), { code: "23505" });
  });
});

test("migration can be rolled back", async () => {
  await withSchema(async (db, trx) => {
    await migration.down(trx);
    const { rows } = await db.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'tally_guid'`, [SCHEMA]
    );
    assert.equal(rows.length, 0);
  });
});

const service = await import("../../src/services/stockMapping.service.js");
const { getStockGroupSummaryXML } = await import("../../src/services/xmlBuilder.js");

const master = (db, item_name, extra = {}) =>
  insert(db, "stock_group_summary", { company_id: COMPANY, company_name: "__test", item_name, group_name: "__test_group", ...extra });
const mapped = (db, item, extra = {}) =>
  insert(db, "vehicle_models", { company_id: COMPANY, name: item, color: "Red", tally_item_name: item, ...extra });
const read = async (db, table, id) => (await db.query(`SELECT * FROM ${SCHEMA}.${table} WHERE id = $1`, [id])).rows[0];
const rename = async (db, from, to, guid) => {
  await db.query(`UPDATE ${SCHEMA}.stock_group_summary SET deleted_at = now() WHERE item_name = $1`, [from]);
  await db.query(`DELETE FROM ${SCHEMA}.stock_group_summary WHERE item_name = $1`, [to]);
  await master(db, to, { tally_guid: guid });
};

test("request asks Tally for the GUID", () => {
  assert.match(getStockGroupSummaryXML("Co"), /<NATIVEMETHOD>Guid<\/NATIVEMETHOD>/);
});

test("parseGuid reads both forms Tally sends", () => {
  assert.equal(service.parseGuid(" abc-1 "), "abc-1");
  assert.equal(service.parseGuid({ _: "abc-2" }), "abc-2");
  assert.equal(service.parseGuid({ "#text": "abc-3" }), "abc-3");
  assert.equal(service.parseGuid(undefined), null);
  assert.equal(service.parseGuid(""), null);
});

test("rename follows the GUID and keeps the first old name", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_A", { tally_guid: "g1" });
    const { id } = await mapped(db, "__test_A", { tally_guid: "g1" });
    await rename(db, "__test_A", "__test_B", "g1");
    assert.equal(await service.followTallyRenames(db, COMPANY), 1);
    let row = await read(db, "vehicle_models", id);
    assert.deepEqual([row.tally_item_name, row.previous_tally_name], ["__test_B", "__test_A"]);

    await rename(db, "__test_B", "__test_C", "g1");
    await service.followTallyRenames(db, COMPANY);
    row = await read(db, "vehicle_models", id);
    assert.deepEqual([row.tally_item_name, row.previous_tally_name], ["__test_C", "__test_A"]);

    await rename(db, "__test_C", "__test_A", "g1");
    await service.followTallyRenames(db, COMPANY);
    row = await read(db, "vehicle_models", id);
    assert.deepEqual([row.tally_item_name, row.previous_tally_name], ["__test_A", null]);
  });
});

test("no GUID, no guess", async () => {
  await withSchema(async (db) => {
    const { id } = await mapped(db, "__test_old");
    await master(db, "__test_new", { tally_guid: "g9" });
    assert.equal(await service.followTallyRenames(db, COMPANY), 0);
    assert.equal((await read(db, "vehicle_models", id)).tally_item_name, "__test_old");
  });
});

test("missing GUID is filled by name, in all three lists", async () => {
  await withSchema(async (db) => {
    await master(db, "__test  Spaced", { tally_guid: "g2" });
    await master(db, "__test_guard", { tally_guid: "g3" });
    await master(db, "__test_junk", { tally_guid: "g4" });
    const model = await mapped(db, "__test spaced");
    const acc = await insert(db, "accessories", { company_id: COMPANY, name: "g", tally_item_name: "__test_guard" });
    const junk = await insert(db, "ignored_stock_items", { company_id: COMPANY, tally_item_name: "__test_junk" });
    await service.followTallyRenames(db, COMPANY);
    assert.equal((await read(db, "vehicle_models", model.id)).tally_guid, "g2");
    assert.equal((await read(db, "accessories", acc.id)).tally_guid, "g3");
    assert.equal((await read(db, "ignored_stock_items", junk.id)).tally_guid, "g4");
  });
});

test("a rename onto a name another record holds does not break the sync", async () => {
  await withSchema(async (db) => {
    const first = await mapped(db, "__test_one", { tally_guid: "g1" });
    await mapped(db, "__test_two", { tally_guid: "g2" });
    await master(db, "__test_two", { tally_guid: "g1" });
    assert.equal(await service.followTallyRenames(db, COMPANY), 0);
    assert.equal((await read(db, "vehicle_models", first.id)).tally_item_name, "__test_one");
  });
});
