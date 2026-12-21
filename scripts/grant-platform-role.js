/**
 * Gives an existing account access to the internal admin dashboard.
 *
 *   node scripts/grant-platform-role.js <email> admin|viewer|none
 *
 * Sign up in the app first (that creates the SuperTokens login), then run this against the same database.
 */
import "dotenv/config";
import pool from "../src/db/index.js";
import { DB_SCHEMA } from "../src/config/db.js";

const ROLES = { admin: "platform_admin", viewer: "support_viewer", none: "user" };
const [email, level] = process.argv.slice(2);

if (!email || !ROLES[level]) {
    console.log("Usage: node scripts/grant-platform-role.js <email> admin|viewer|none");
    process.exit(1);
}

console.log(`Database host: ${process.env.DB_HOST}`);
const { rows } = await pool.query(
    `UPDATE ${DB_SCHEMA}.users SET role = $1 WHERE lower(email) = lower($2) RETURNING email, role`,
    [ROLES[level], email]
);
console.log(rows.length ? `${rows[0].email} is now ${rows[0].role}` : `No account with the email ${email}. Sign up first.`);
await pool.end();
process.exit(rows.length ? 0 : 1);
