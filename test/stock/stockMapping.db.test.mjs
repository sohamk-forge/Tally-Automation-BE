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
