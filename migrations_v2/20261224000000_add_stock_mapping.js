import { DB_SCHEMA } from "../src/config/db.js";

// Links the models and accessories offered at booking to the Tally stock item
// each one stands for, so the item can be followed through a rename.
const MAPPED = ["vehicle_models", "accessories"];
const WITH_LINK = [...MAPPED, "ignored_stock_items"];

export async function up(knex) {
  const S = DB_SCHEMA;
  await knex.raw(`ALTER TABLE ${S}.stock_group_summary ADD COLUMN tally_guid text`);

  for (const table of MAPPED) {
    await knex.raw(`
      ALTER TABLE ${S}.${table}
        ADD COLUMN tally_item_name text,
        ADD COLUMN tally_guid text,
        ADD COLUMN previous_tally_name text,
        ADD COLUMN mapped_at timestamptz
    `);
  }

  // Items staff marked "Don't sell".
  await knex.raw(`
    CREATE TABLE ${S}.ignored_stock_items (
      id serial PRIMARY KEY,
      company_id integer NOT NULL,
      tally_item_name text NOT NULL,
      tally_guid text,
      previous_tally_name text,
      mapped_at timestamptz NOT NULL DEFAULT now()
    )
  `);

  for (const table of WITH_LINK) {
    await knex.raw(`
      CREATE UNIQUE INDEX ${table}_tally_item_uq
      ON ${S}.${table} (company_id, lower(tally_item_name))
      WHERE tally_item_name IS NOT NULL
    `);
  }

  // One model can now have a row per colour.
  await knex.raw(`DROP INDEX ${S}.vehicle_models_name_uq`);
  await knex.raw(`
    CREATE UNIQUE INDEX vehicle_models_name_uq
    ON ${S}.vehicle_models (company_id, lower(name), lower(coalesce(color, '')))
  `);
}

// Restoring the old name rule fails if two colours now share a name; nothing is deleted.
export async function down(knex) {
  const S = DB_SCHEMA;
  await knex.raw(`DROP INDEX ${S}.vehicle_models_name_uq`);
  await knex.raw(`CREATE UNIQUE INDEX vehicle_models_name_uq ON ${S}.vehicle_models (company_id, lower(name))`);
  await knex.raw(`DROP TABLE ${S}.ignored_stock_items`);
  for (const table of MAPPED) {
    await knex.raw(`DROP INDEX ${S}.${table}_tally_item_uq`);
    await knex.raw(`
      ALTER TABLE ${S}.${table}
        DROP COLUMN tally_item_name, DROP COLUMN tally_guid,
        DROP COLUMN previous_tally_name, DROP COLUMN mapped_at
    `);
  }
  await knex.raw(`ALTER TABLE ${S}.stock_group_summary DROP COLUMN tally_guid`);
}
