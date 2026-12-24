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
const service = await import("../../src/services/stockMapping.service.js");
const { getStockGroupSummaryXML } = await import("../../src/services/xmlBuilder.js");
const { branchGodownsFor } = await import("../../src/services/memberPages.service.js");

const knex = knexLib(knexConfig.development);
after(() => knex.destroy());

const TABLES = ["stock_group_summary", "vehicle_models", "accessories", "vehicle_prices", "stock_godown_balance", "branches", "member_roles", "stock_batches"];
const ROLLBACK = new Error("rollback");

async function withSchema(run) {
  await knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    await trx.raw(`CREATE SCHEMA ${SCHEMA}`);
    for (const name of TABLES) {
      await trx.raw(`CREATE TABLE ${SCHEMA}.${name} (LIKE app_test.${name} INCLUDING DEFAULTS INCLUDING CONSTRAINTS)`);
    }
    // The real tables may already have this migration; take it off the copies.
    for (const [name, columns] of [
      ["stock_group_summary", ["tally_guid"]],
      ["vehicle_models", ["tally_item_name", "tally_guid", "previous_tally_name", "mapped_at"]],
      ["accessories", ["tally_item_name", "tally_guid", "previous_tally_name", "mapped_at"]],
    ]) {
      for (const column of columns) await trx.raw(`ALTER TABLE ${SCHEMA}.${name} DROP COLUMN IF EXISTS ${column}`);
    }
    await trx.raw(`CREATE UNIQUE INDEX vehicle_models_name_uq ON ${SCHEMA}.vehicle_models (company_id, lower(name))`);
    await trx.raw(`CREATE UNIQUE INDEX accessories_name_uq ON ${SCHEMA}.accessories (company_id, lower(name))`);
    await migration.up(trx);
    await trx.raw(`CREATE TABLE ${SCHEMA}.bookings (id serial PRIMARY KEY, company_id int, branch_id int, model_id int, colour text, chassis_no text)`);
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

const stock = (db, item_name, closing_qty, godown_name = "__test_godown") =>
  insert(db, "stock_godown_balance", { company_id: COMPANY, company_name: "__test", godown_name, item_name, closing_qty, closing_rate: 0, closing_value: 0, is_group: false });
const branch = async (db, tally_godown) =>
  (await insert(db, "branches", { company_id: COMPANY, name: `__test ${tally_godown}`, code: `T${tally_godown.length}`, tally_godown, is_active: true })).id;
const vehicle = (item_name, name = item_name, colour = "Red") => ({ item_name, type: "vehicle", name, colour });

test("suggestMapping splits off only colours staff have already saved", () => {
  const moon = "CHETAK C35 03 MOON WHITE";
  assert.deepEqual(service.suggestMapping(moon, []), { name: moon, colour: "" });
  assert.deepEqual(service.suggestMapping(moon, ["White", "Moon White"]), { name: "CHETAK C35 03", colour: "Moon White" });
  assert.deepEqual(service.suggestMapping("CHETAK C35 01 brooklyn black", ["Brooklyn Black"]), { name: "CHETAK C35 01", colour: "Brooklyn Black" });
  assert.deepEqual(service.suggestMapping("Black Helmet", ["Black"]), { name: "Black Helmet", colour: "" });
});

test("zero and negative stock are listed, not sellable", async () => {
  await withSchema(async (db) => {
    const id = await branch(db, "__test_godown");
    const ids = {};
    for (const [item, qty] of [["__test_zero", 0], ["__test_minus", -435], ["__test_two", 2]]) {
      await master(db, item);
      await stock(db, item, qty);
      await service.saveMapping(db, COMPANY, vehicle(item));
    }
    const items = await service.listStockItems(db, COMPANY, ["__test_godown"]);
    assert.equal(items.length, 3);
    for (const item of items) ids[item.item_name] = item.mapping.record_id;
    assert.deepEqual(await service.sellableIds(db, COMPANY, id), { godown: "__test_godown", model_ids: [ids.__test_two], accessory_ids: [] });
  });
});

test("spacing differences make one row, and a mapped item Tally dropped is flagged", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_X RED");
    await stock(db, "__test_X  RED", 1);
    await mapped(db, "__test_gone");
    const items = await service.listStockItems(db, COMPANY, ["__test_godown"]);
    assert.deepEqual(items.map((i) => [i.item_name.replace(/\s+/g, " "), i.quantity, i.deleted]), [["__test_gone", 0, true], ["__test_X RED", 1, false]]);
  });
});

test("branch without godown sells nothing", async () => {
  await withSchema(async (db) => {
    const id = await branch(db, "");
    assert.deepEqual(await service.sellableIds(db, COMPANY, id), { godown: "", model_ids: [], accessory_ids: [] });
  });
});

test("mapping adopts a hand-typed record, and a new colour moves its prices", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_item", { tally_guid: "g7" });
    const old = await insert(db, "vehicle_models", { company_id: COMPANY, name: "Chetak", color: "White" });
    await insert(db, "vehicle_prices", { company_id: COMPANY, model_id: old.id, colour: "White", ex_showroom: 100, effective_from: "2026-01-01" });
    await service.saveMapping(db, COMPANY, vehicle("__test_item", "chetak", "white"));
    let row = await read(db, "vehicle_models", old.id);
    assert.deepEqual([row.tally_item_name, row.tally_guid], ["__test_item", "g7"]);

    await service.saveMapping(db, COMPANY, vehicle("__test_item", "Chetak", "Moon White"));
    const prices = await db.query(`SELECT colour FROM ${SCHEMA}.vehicle_prices WHERE model_id = $1`, [old.id]);
    assert.deepEqual(prices.rows.map((p) => p.colour), ["Moon White"]);
  });
});

test("changing the type leaves one link", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_item");
    await stock(db, "__test_item", 1);
    const only = async () => (await service.listStockItems(db, COMPANY, ["__test_godown"]))[0].mapping;
    await service.saveMapping(db, COMPANY, vehicle("__test_item"));
    await service.saveMapping(db, COMPANY, { item_name: "__test_item", type: "accessory", name: "Guard", rate: 700, brand_type: "other" });
    let mapping = await only();
    assert.deepEqual([mapping.type, mapping.name, mapping.rate, mapping.brand_type], ["accessory", "Guard", 700, "other"]);
    await service.saveMapping(db, COMPANY, { item_name: "__test_item", type: "ignored" });
    assert.equal((await only()).type, "ignored");
    await service.saveMapping(db, COMPANY, { item_name: "__test_item", type: "none" });
    assert.equal(await only(), null);
  });
});

test("duplicate name and colour is refused", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_1");
    await master(db, "__test_2");
    await service.saveMapping(db, COMPANY, vehicle("__test_1", "Same", "Red"));
    await db.query("SAVEPOINT dup");
    await assert.rejects(service.saveMapping(db, COMPANY, vehicle("__test_2", "same", "red")), { status: 409 });
    await db.query("ROLLBACK TO SAVEPOINT dup");
  });
});

test("bad input is refused before anything is written", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_1");
    for (const [input, status] of [
      [{ item_name: "__test_1", type: "vehicle", name: "A", colour: " " }, 400],
      [{ item_name: "__test_1", type: "accessory", name: "A", rate: -1 }, 400],
      [{ item_name: "__test_1", type: "tractor" }, 400],
      [vehicle("__test_missing"), 404],
    ]) {
      await assert.rejects(service.saveMapping(db, COMPANY, input), { status });
    }
  });
});

test("group remembers the type", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_1");
    await master(db, "__test_2");
    await stock(db, "__test_2", 1);
    await service.saveMapping(db, COMPANY, { item_name: "__test_1", type: "accessory", name: "A", rate: 1 });
    const items = await service.listStockItems(db, COMPANY, ["__test_godown"]);
    assert.equal(items.find((i) => i.item_name === "__test_2").suggestion.type, "accessory");
  });
});

test("acknowledging a rename clears the old name", async () => {
  await withSchema(async (db) => {
    const { id } = await mapped(db, "__test_new", { previous_tally_name: "__test_old" });
    await service.acknowledgeRename(db, COMPANY, "__test_new");
    assert.equal((await read(db, "vehicle_models", id)).previous_tally_name, null);
  });
});

test("a person sees their own branches' godowns, or all when their role names none", async () => {
  await withSchema(async (db) => {
    const first = await branch(db, "__test_g1");
    await branch(db, "__test_god2");
    await branch(db, "");
    assert.deepEqual(await branchGodownsFor(COMPANY, 5, db), ["__test_g1", "__test_god2"]);
    await insert(db, "member_roles", { company_id: COMPANY, user_id: 5, role_id: 1, branch_id: first });
    assert.deepEqual(await branchGodownsFor(COMPANY, 5, db), ["__test_g1"]);
  });
});

test("an invoice takes the item of the booked colour, never another colour's", async () => {
  await withSchema(async (db) => {
    const red = await mapped(db, "__test_RED", { name: "Zip", color: "Red" });
    await mapped(db, "__test_BLUE", { name: "Zip", color: "Blue" });
    const legacy = await insert(db, "vehicle_models", { company_id: COMPANY, name: "Old", color: "Red" });
    const of = (id, colour) => service.vehicleTallyItem(db, COMPANY, id, colour);
    assert.deepEqual(await of(red.id, " blue "), { tally_item_name: "__test_BLUE", model_mapped: true });
    assert.deepEqual(await of(red.id, "Red"), { tally_item_name: "__test_RED", model_mapped: true });
    assert.deepEqual(await of(red.id, "Green"), { tally_item_name: null, model_mapped: true });
    assert.deepEqual(await of(legacy.id, "Red"), { tally_item_name: null, model_mapped: false });
  });
});

test("a later rename after a collision cannot fail the sync", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_one", { tally_guid: "g1" });
    await master(db, "__test_two", { tally_guid: "g2" });
    const one = await mapped(db, "__test_one", { tally_guid: "g1" });
    const two = await mapped(db, "__test_two", { tally_guid: "g2" });
    await db.query(`DELETE FROM ${SCHEMA}.stock_group_summary`);
    await master(db, "__test_two", { tally_guid: "g1" });
    await service.followTallyRenames(db, COMPANY);
    assert.equal((await read(db, "vehicle_models", two.id)).tally_guid, "g2");
    await rename(db, "__test_two", "__test_three", "g1");
    await service.followTallyRenames(db, COMPANY);
    assert.equal((await read(db, "vehicle_models", one.id)).tally_item_name, "__test_three");
    assert.equal((await read(db, "vehicle_models", two.id)).tally_item_name, "__test_two");
  });
});

test("two items swapping names keep their own records, and both are flagged", async () => {
  await withSchema(async (db) => {
    const a = await mapped(db, "__test_A", { tally_guid: "g1" });
    const b = await mapped(db, "__test_B", { tally_guid: "g2" });
    await master(db, "__test_B", { tally_guid: "g1" });
    await master(db, "__test_A", { tally_guid: "g2" });
    assert.equal(await service.followTallyRenames(db, COMPANY), 2);
    const names = async (id) => { const r = await read(db, "vehicle_models", id); return [r.tally_item_name, r.previous_tally_name]; };
    assert.deepEqual(await names(a.id), ["__test_B", "__test_A"]);
    assert.deepEqual(await names(b.id), ["__test_A", "__test_B"]);
  });
});

test("renaming onto an unlinked record says what is in the way", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_1");
    await insert(db, "vehicle_models", { company_id: COMPANY, name: "Typed", color: "Red" });
    await insert(db, "accessories", { company_id: COMPANY, name: "Guard" });
    await service.saveMapping(db, COMPANY, vehicle("__test_1", "Fresh"));
    await assert.rejects(service.saveMapping(db, COMPANY, vehicle("__test_1", "typed")),
      { status: 409, message: /earlier.*Remove mapping/ });

    await master(db, "__test_2");
    const accessory = (name) => ({ item_name: "__test_2", type: "accessory", name, rate: 1 });
    await service.saveMapping(db, COMPANY, accessory("Mat"));
    await assert.rejects(service.saveMapping(db, COMPANY, accessory("guard")),
      { status: 409, message: /earlier.*Remove mapping/ });
  });
});

const batch = (db, item_name, batch_no, quantity = 1, godown_name = "__test_godown") =>
  insert(db, "stock_batches", { company_id: COMPANY, item_name, godown_name, batch_no, quantity });
const booking = (db, row) => insert(db, "bookings", { company_id: COMPANY, ...row });

test("a stock item lists its batches in the godown, with the booking that holds one", async () => {
  await withSchema(async (db) => {
    await master(db, "__test_ A");
    await stock(db, "__test_ A", 2);
    await batch(db, "__test_  A", "VIN2");
    await batch(db, "__test_ A", "VIN1");
    await batch(db, "__test_ A", "GONE", 0);
    await batch(db, "__test_ A", "ELSEWHERE", 1, "__test_other");
    const held = await booking(db, { chassis_no: " vin2 " });
    const [item] = await service.listStockItems(db, COMPANY, ["__test_godown"]);
    assert.deepEqual(item.batches, [{ batch_no: "VIN1", booking_id: null }, { batch_no: "VIN2", booking_id: held.id }]);
  });
});

test("allocation offers only free batches of the booked model and colour in that godown", async () => {
  await withSchema(async (db) => {
    const red = await mapped(db, "__test_RED", { name: "Zip", color: "Red" });
    await mapped(db, "__test_BLUE", { name: "Zip", color: "Blue" });
    const branchId = await branch(db, "__test_godown");
    await batch(db, "__test_RED", "R1");
    await batch(db, "__test_BLUE", "B1");
    await batch(db, "__test_BLUE", "B2");
    await batch(db, "__test_BLUE", "B3", 1, "__test_other");
    await booking(db, { chassis_no: "b2" });
    const mine = await booking(db, { branch_id: branchId, model_id: red.id, colour: "blue" });
    assert.deepEqual(await service.allocationBatches(db, COMPANY, mine.id), { reason: "", batches: ["B1"] });

    const green = await booking(db, { branch_id: branchId, model_id: red.id, colour: "Green" });
    assert.deepEqual(await service.allocationBatches(db, COMPANY, green.id), { reason: "not_mapped", batches: [] });
    const nowhere = await booking(db, { branch_id: await branch(db, ""), model_id: red.id, colour: "Red" });
    assert.deepEqual(await service.allocationBatches(db, COMPANY, nowhere.id), { reason: "no_godown", batches: [] });
    await db.query(`DELETE FROM ${SCHEMA}.stock_batches`);
    assert.deepEqual(await service.allocationBatches(db, COMPANY, mine.id), { reason: "no_stock", batches: [] });
    await assert.rejects(service.allocationBatches(db, COMPANY + 1, mine.id), { status: 404 });
  });
});
