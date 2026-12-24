// The link between a Tally stock item and the model or accessory offered at booking.
import { DB_SCHEMA as S } from "../config/db.js";

const TABLES = ["vehicle_models", "accessories", "ignored_stock_items"];

// Item names are compared ignoring case and repeated spaces (same rule as stockKey).
const key = (column) => `regexp_replace(lower(trim(${column})), '\\s+', ' ', 'g')`;

export function parseGuid(raw) {
  const value = raw && typeof raw === "object" ? raw._ ?? raw["#text"] : raw;
  return String(value ?? "").trim() || null;
}

// Moves records to the new name of the item carrying their GUID. Done in one
// pass over the whole list, so two items swapping names both follow.
async function moveRenamed(db, table, companyId) {
  const { rows } = await db.query(`
    SELECT DISTINCT ON (t.id) t.id, t.tally_item_name AS current, t.previous_tally_name AS previous, s.item_name AS target
      FROM ${S}.${table} t
      JOIN ${S}.stock_group_summary s
        ON s.company_id = t.company_id AND s.tally_guid = t.tally_guid AND s.deleted_at IS NULL
     WHERE t.company_id = $1 AND t.tally_item_name IS NOT NULL
       AND ${key("s.item_name")} <> ${key("t.tally_item_name")}
       AND NOT EXISTS (SELECT 1 FROM ${S}.stock_group_summary o
            WHERE o.company_id = t.company_id AND o.deleted_at IS NULL
              AND o.tally_guid = t.tally_guid AND ${key("o.item_name")} = ${key("t.tally_item_name")})
     ORDER BY t.id, s.id DESC
  `, [companyId]);
  if (!rows.length) return 0;

  const held = (await db.query(
    `SELECT id, tally_item_name FROM ${S}.${table} WHERE company_id = $1 AND tally_item_name IS NOT NULL`, [companyId]
  )).rows;
  // A record may not move onto a name another record keeps.
  let moving = rows;
  for (let before = -1; before !== moving.length;) {
    before = moving.length;
    const ids = new Set(moving.map((m) => m.id));
    const taken = new Set(held.filter((h) => !ids.has(h.id)).map((h) => jsKey(h.tally_item_name)));
    moving = moving.filter((m) => {
      const target = jsKey(m.target);
      if (taken.has(target)) return false;
      taken.add(target);
      return true;
    });
  }

  // Park them first: the unique index is checked row by row.
  for (const m of moving) {
    await db.query(`UPDATE ${S}.${table} SET tally_item_name = $2 WHERE id = $1`, [m.id, `__moving__${m.id}`]);
  }
  for (const m of moving) {
    const original = m.previous ?? m.current;
    await db.query(
      `UPDATE ${S}.${table} SET tally_item_name = $2, previous_tally_name = $3 WHERE id = $1`,
      [m.id, m.target, jsKey(original) === jsKey(m.target) ? null : original]
    );
  }
  return moving.length;
}

// Run after a stock item sync. A renamed item keeps its GUID in Tally, so the
// record moves to the new name; without a GUID nothing is guessed.
export async function followTallyRenames(db, companyId) {
  let renamed = 0;
  for (const table of TABLES) {
    renamed += await moveRenamed(db, table, companyId);

    // A GUID is taken from the item of the same name only when the record has
    // none, or its own is gone from Tally and no other record holds the new one.
    await db.query(`
      UPDATE ${S}.${table} t
         SET tally_guid = s.tally_guid
        FROM ${S}.stock_group_summary s
       WHERE t.company_id = $1 AND s.company_id = t.company_id AND s.deleted_at IS NULL
         AND s.tally_guid IS NOT NULL AND t.tally_guid IS DISTINCT FROM s.tally_guid
         AND ${key("s.item_name")} = ${key("t.tally_item_name")}
         AND (t.tally_guid IS NULL OR NOT EXISTS (SELECT 1 FROM ${S}.stock_group_summary o
              WHERE o.company_id = t.company_id AND o.deleted_at IS NULL AND o.tally_guid = t.tally_guid))
         AND NOT EXISTS (SELECT 1 FROM ${S}.${table} x
              WHERE x.company_id = t.company_id AND x.id <> t.id AND x.tally_guid = s.tally_guid)
    `, [companyId]);
  }
  return renamed;
}

const SHADES = new Set(["moon", "pearl", "matte", "matt", "metallic", "dark", "light"]);
const COLOURS = new Set(["white", "black", "red", "blue", "grey", "gray", "silver", "green", "yellow", "orange", "brown", "beige", "maroon"]);
const TYPES = ["vehicle", "accessory", "ignored", "none"];

const titleCase = (text) => text.toLowerCase().replace(/(^|\s)\S/g, (c) => c.toUpperCase());

// A starting guess for the mapping form; staff confirm or correct it.
export function suggestMapping(itemName, knownColours = []) {
  const words = String(itemName ?? "").trim().split(/\s+/).filter(Boolean);
  const lower = words.map((w) => w.toLowerCase());
  let start = -1;
  let end = words.length;

  const known = knownColours
    .map((c) => String(c ?? "").trim().toLowerCase().split(/\s+/))
    .filter((c) => c[0] && c.length < words.length && lower.slice(-c.length).join(" ") === c.join(" "))
    .sort((a, b) => b.length - a.length)[0];
  if (known) {
    start = words.length - known.length;
  } else {
    const at = lower.findLastIndex((w) => COLOURS.has(w));
    if (at >= 0) {
      start = at > 0 && SHADES.has(lower[at - 1]) ? at - 1 : at;
      end = at + 1;
    }
  }

  const name = start < 0 ? words : [...words.slice(0, start), ...words.slice(end)];
  if (start < 0 || !name.length) return { name: words.join(" "), colour: "" };
  return { name: name.join(" "), colour: titleCase(words.slice(start, end).join(" ")) };
}

const failure = (status, message) => Object.assign(new Error(message), { status });
const jsKey = (name) => String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();

const itemMaster = async (db, companyId) => {
  const { rows } = await db.query(`
    SELECT DISTINCT ON (${key("item_name")}) item_name, group_name, tally_guid
      FROM ${S}.stock_group_summary
     WHERE company_id = $1 AND deleted_at IS NULL
     ORDER BY ${key("item_name")}, id DESC
  `, [companyId]);
  return new Map(rows.map((row) => [jsKey(row.item_name), row]));
};

const COLUMNS = {
  vehicle_models: "id, name, color AS colour, NULL::text AS brand_type, NULL::numeric AS rate",
  accessories: "id, name, NULL::text AS colour, brand_type, rate",
  ignored_stock_items: "id, NULL::text AS name, NULL::text AS colour, NULL::text AS brand_type, NULL::numeric AS rate",
};
const TYPE_OF = { vehicle_models: "vehicle", accessories: "accessory", ignored_stock_items: "ignored" };

const mappings = async (db, companyId) => {
  const all = [];
  for (const table of TABLES) {
    const { rows } = await db.query(`
      SELECT ${COLUMNS[table]}, tally_item_name, previous_tally_name, mapped_at
        FROM ${S}.${table}
       WHERE company_id = $1 AND tally_item_name IS NOT NULL
    `, [companyId]);
    all.push(...rows.map((row) => ({ ...row, type: TYPE_OF[table] })));
  }
  return all;
};

// Every item in these godowns, plus every mapped item no longer among them.
export async function listStockItems(db, companyId, godowns) {
  const { rows: balances } = await db.query(`
    SELECT godown_name, item_name, closing_qty::float AS quantity
      FROM ${S}.stock_godown_balance
     WHERE company_id = $1 AND NOT is_group AND lower(trim(godown_name)) = ANY($2::text[])
  `, [companyId, godowns.map((g) => g.trim().toLowerCase())]);
  const master = await itemMaster(db, companyId);
  const linked = await mappings(db, companyId);

  const items = new Map();
  const entry = (name) => {
    const k = jsKey(name);
    if (!items.has(k)) {
      const known = master.get(k);
      items.set(k, { item_name: known?.item_name ?? name, group_name: known?.group_name ?? "", quantity: 0, godowns: [], deleted: false, mapping: null });
    }
    return items.get(k);
  };

  for (const row of balances) {
    const item = entry(row.item_name);
    item.quantity += row.quantity;
    item.godowns.push({ godown_name: row.godown_name, quantity: row.quantity });
  }

  // The type last chosen for each Tally group pre-fills the next item of that group.
  const groupType = new Map();
  for (const m of [...linked].sort((a, b) => new Date(a.mapped_at ?? 0) - new Date(b.mapped_at ?? 0))) {
    const group = master.get(jsKey(m.tally_item_name))?.group_name;
    if (group) groupType.set(group, m.type);
    const item = entry(m.tally_item_name);
    item.deleted = !master.has(jsKey(m.tally_item_name));
    item.mapping = {
      type: m.type, record_id: m.id, name: m.name, colour: m.colour, brand_type: m.brand_type,
      rate: m.rate === null ? null : Number(m.rate), previous_name: m.previous_tally_name,
    };
  }

  const colours = linked.map((m) => m.colour).filter(Boolean);
  return [...items.values()]
    .map((item) => ({ ...item, suggestion: { type: groupType.get(item.group_name) ?? "", ...suggestMapping(item.item_name, colours) } }))
    .sort((a, b) => a.item_name.localeCompare(b.item_name, "en", { sensitivity: "base" }));
}

function checkInput({ item_name, type, name, colour, brand_type = "company", rate }) {
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  const clean = { item: text(item_name), type, name: text(name), colour: text(colour), brand: brand_type, rate };
  if (!clean.item) throw failure(400, "item_name is required");
  if (!TYPES.includes(type)) throw failure(400, "type must be vehicle, accessory, ignored or none");
  if (type === "vehicle" && (!clean.name || !clean.colour)) throw failure(400, "Model name and colour are required");
  if (type === "accessory") {
    if (!clean.name) throw failure(400, "Accessory name is required");
    if (typeof rate !== "number" || !/^\d{1,10}(\.\d{1,2})?$/.test(String(rate))) throw failure(400, "Rate must be zero or more, up to 2 decimals");
    if (!["company", "other"].includes(brand_type)) throw failure(400, "brand_type must be company or other");
  }
  return clean;
}

const linkedRow = async (db, table, companyId, item) => (await db.query(
  `SELECT * FROM ${S}.${table} WHERE company_id = $1 AND ${key("tally_item_name")} = ${key("$2::text")}`,
  [companyId, item]
)).rows[0];

// The item stops pointing at these records. Models and accessories stay, for old bookings.
async function unlink(db, companyId, item, keep) {
  for (const table of TABLES.filter((t) => TYPE_OF[t] !== keep)) {
    const where = `WHERE company_id = $1 AND ${key("tally_item_name")} = ${key("$2::text")}`;
    await db.query(
      table === "ignored_stock_items"
        ? `DELETE FROM ${S}.${table} ${where}`
        : `UPDATE ${S}.${table} SET tally_item_name = NULL, tally_guid = NULL, previous_tally_name = NULL, mapped_at = NULL ${where}`,
      [companyId, item]
    );
  }
}

// A record typed in earlier can hold the name a mapping is being corrected to.
async function refuseIfLeftOver(db, table, companyId, match, values, what) {
  const { rows } = await db.query(
    `SELECT 1 FROM ${S}.${table} WHERE company_id = $1 AND tally_item_name IS NULL ${match} LIMIT 1`,
    [companyId, ...values]
  );
  if (rows.length) throw failure(409, `${what} already exists from earlier. Use Remove mapping, then map this item with that name.`);
}

async function saveVehicle(db, companyId, { name, colour }, item, guid) {
  let row = await linkedRow(db, "vehicle_models", companyId, item);
  if (row) {
    await refuseIfLeftOver(db, "vehicle_models", companyId,
      "AND lower(name) = lower($2) AND lower(coalesce(color, '')) = lower($3)", [name, colour], `A model "${name}" in ${colour}`);
  }
  if (row && String(row.color ?? "").toLowerCase() !== colour.toLowerCase()) {
    await db.query(
      `UPDATE ${S}.vehicle_prices SET colour = $3 WHERE company_id = $1 AND model_id = $2 AND lower(trim(colour)) = lower(trim($4))`,
      [companyId, row.id, colour, row.color ?? ""]
    );
  }
  // A model typed by hand earlier is taken over, so its prices stay with it.
  row ??= (await db.query(
    `SELECT id FROM ${S}.vehicle_models
      WHERE company_id = $1 AND tally_item_name IS NULL AND lower(name) = lower($2) AND lower(coalesce(color, '')) = lower($3)
      LIMIT 1`,
    [companyId, name, colour]
  )).rows[0];
  if (row) {
    await db.query(
      `UPDATE ${S}.vehicle_models SET name = $2, color = $3, tally_item_name = $4, tally_guid = $5, is_active = true, mapped_at = now() WHERE id = $1`,
      [row.id, name, colour, item, guid]
    );
  } else {
    await db.query(
      `INSERT INTO ${S}.vehicle_models (company_id, name, color, units_in_stock, is_active, tally_item_name, tally_guid, mapped_at)
       VALUES ($1, $2, $3, 0, true, $4, $5, now())`,
      [companyId, name, colour, item, guid]
    );
  }
}

async function saveAccessory(db, companyId, { name, rate, brand }, item, guid) {
  const linked = await linkedRow(db, "accessories", companyId, item);
  if (linked) await refuseIfLeftOver(db, "accessories", companyId, "AND lower(name) = lower($2)", [name], `An accessory "${name}"`);
  const row = linked ?? (await db.query(
    `SELECT id FROM ${S}.accessories WHERE company_id = $1 AND tally_item_name IS NULL AND lower(name) = lower($2) LIMIT 1`,
    [companyId, name]
  )).rows[0];
  if (row) {
    await db.query(
      `UPDATE ${S}.accessories SET name = $2, rate = $3, brand_type = $4, tally_item_name = $5, tally_guid = $6, is_active = true, mapped_at = now() WHERE id = $1`,
      [row.id, name, rate, brand, item, guid]
    );
  } else {
    await db.query(
      `INSERT INTO ${S}.accessories (company_id, name, rate, brand_type, is_active, tally_item_name, tally_guid, mapped_at)
       VALUES ($1, $2, $3, $4, true, $5, $6, now())`,
      [companyId, name, rate, brand, item, guid]
    );
  }
}

async function saveIgnored(db, companyId, item, guid) {
  if (await linkedRow(db, "ignored_stock_items", companyId, item)) return;
  await db.query(
    `INSERT INTO ${S}.ignored_stock_items (company_id, tally_item_name, tally_guid) VALUES ($1, $2, $3)`,
    [companyId, item, guid]
  );
}

// Call inside a transaction.
export async function saveMapping(db, companyId, input) {
  const clean = checkInput(input);
  const known = (await itemMaster(db, companyId)).get(jsKey(clean.item));
  if (!known && clean.type !== "none") throw failure(404, "This item is not in the synced Tally stock");
  const item = known?.item_name ?? clean.item;
  const guid = known?.tally_guid ?? null;

  try {
    await unlink(db, companyId, item, clean.type);
    if (clean.type === "vehicle") await saveVehicle(db, companyId, clean, item, guid);
    if (clean.type === "accessory") await saveAccessory(db, companyId, clean, item, guid);
    if (clean.type === "ignored") await saveIgnored(db, companyId, item, guid);
  } catch (error) {
    if (error.code === "23505") {
      throw failure(409, clean.type === "accessory"
        ? "Another Tally item already uses this name"
        : "Another Tally item already uses this name and colour");
    }
    throw error;
  }
}

export async function acknowledgeRename(db, companyId, item) {
  for (const table of TABLES) {
    await db.query(
      `UPDATE ${S}.${table} SET previous_tally_name = NULL WHERE company_id = $1 AND ${key("tally_item_name")} = ${key("$2::text")}`,
      [companyId, item]
    );
  }
}

// The Tally item a booking of this model in this colour stands for. Each colour
// is its own item, so another colour's is never returned.
export async function vehicleTallyItem(db, companyId, modelId, colour) {
  const { rows } = await db.query(`
    SELECT max(s.tally_item_name) FILTER (WHERE lower(trim(s.color)) = lower(trim($3))) AS tally_item_name,
           COALESCE(bool_or(s.tally_item_name IS NOT NULL), false) AS model_mapped
      FROM ${S}.vehicle_models m
      JOIN ${S}.vehicle_models s ON s.company_id = m.company_id AND lower(s.name) = lower(m.name)
     WHERE m.company_id = $1 AND m.id = $2
  `, [companyId, modelId, colour ?? ""]);
  return rows[0];
}

// What the salesman may offer at this branch: mapped and in stock in its godown.
export async function sellableIds(db, companyId, branchId) {
  const branch = (await db.query(
    `SELECT COALESCE(TRIM(tally_godown), '') AS godown FROM ${S}.branches WHERE company_id = $1 AND id = $2`,
    [companyId, branchId]
  )).rows[0];
  const godown = branch?.godown ?? "";
  const ids = async (table) => (godown ? (await db.query(`
    SELECT id FROM ${S}.${table}
     WHERE company_id = $1 AND is_active AND ${key("tally_item_name")} IN (
       SELECT ${key("item_name")} FROM ${S}.stock_godown_balance
        WHERE company_id = $1 AND NOT is_group AND lower(trim(godown_name)) = lower($2)
        GROUP BY 1 HAVING sum(closing_qty) > 0)
     ORDER BY id
  `, [companyId, godown])).rows.map((r) => r.id) : []);
  return { godown, model_ids: await ids("vehicle_models"), accessory_ids: await ids("accessories") };
}
