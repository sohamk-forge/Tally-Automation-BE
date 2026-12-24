// Setting a vehicle price is branch-manager work: an active "manager" role that covers the branch
// (that branch, or company-wide). Admin, Accountant, Staff and other roles are refused.
// Local DB only: it adds a temporary "manager" role and two grants on company 23, and removes them afterwards.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import pool from "../../src/db/index.js";
import { assertBranchManager } from "../../src/middleware/companyAccess.middleware.js";

const COMPANY = 23;
const [BRANCH_A, BRANCH_B] = [1, 2];
const ADMIN = 25, STAFF = 34;
const BRANCH_MANAGER = 50; // manager of branch A only
const WIDE_MANAGER = 51; // manager of every branch
const REVOKED_MANAGER = 48; // had the grant, then lost it
let roleId;

before(async () => {
  assert.ok(["localhost", "127.0.0.1"].includes(process.env.DB_HOST), "refusing to run: DB_HOST is not local");
  const r = await pool.query(
    `INSERT INTO app_test.roles (company_id, key, name, scope, managed_by, is_system)
     VALUES ($1, 'manager', 'Branch Manager (test)', 'branch', 'company', false)
     ON CONFLICT (company_id, key) DO NOTHING RETURNING id`, [COMPANY]);
  assert.equal(r.rowCount, 1, "company already has a manager role; test would not clean up safely");
  roleId = r.rows[0].id;
  const grant = (user, branch, revoked = false) => pool.query(
    `INSERT INTO app_test.member_roles (company_id, user_id, role_id, branch_id, revoked_at)
     VALUES ($1,$2,$3,$4, ${revoked ? "now()" : "NULL"})`, [COMPANY, user, roleId, branch]);
  await grant(BRANCH_MANAGER, BRANCH_A);
  await grant(WIDE_MANAGER, null);
  await grant(REVOKED_MANAGER, null, true);
});

after(async () => {
  if (roleId) {
    await pool.query(`DELETE FROM app_test.member_roles WHERE role_id = $1`, [roleId]);
    await pool.query(`DELETE FROM app_test.roles WHERE id = $1`, [roleId]);
  }
  await pool.end();
});

const run = async (userId, branchId, companyId = COMPANY) => {
  const res = { code: null, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  const req = {
    internalUserId: userId,
    companyAccess: { userId, ids: new Set([COMPANY]), byName: new Map(), idsByName: new Map() },
  };
  return { ok: await assertBranchManager(req, res, companyId, branchId), res };
};

test("a branch manager may price their own branch", async () => {
  assert.equal((await run(BRANCH_MANAGER, BRANCH_A)).ok, true);
});

test("a branch manager may not price another branch", async () => {
  const { ok, res } = await run(BRANCH_MANAGER, BRANCH_B);
  assert.equal(ok, false);
  assert.equal(res.code, 403);
});

test("a branch manager may not set an all-branches price", async () => {
  const { ok, res } = await run(BRANCH_MANAGER, null);
  assert.equal(ok, false);
  assert.equal(res.code, 403);
  assert.match(res.body.message, /all branches/);
});

test("a company-wide manager may price any branch and all branches", async () => {
  for (const b of [BRANCH_A, BRANCH_B, null]) assert.equal((await run(WIDE_MANAGER, b)).ok, true, `branch ${b}`);
});

test("the company admin is refused", async () => {
  const { ok, res } = await run(ADMIN, BRANCH_A);
  assert.equal(ok, false);
  assert.equal(res.code, 403);
});

test("a Staff user is refused", async () => {
  assert.equal((await run(STAFF, BRANCH_A)).ok, false);
});

test("a manager whose grant was revoked is refused", async () => {
  assert.equal((await run(REVOKED_MANAGER, BRANCH_A)).ok, false);
});

test("a manager of this company cannot price another company", async () => {
  const { ok, res } = await run(WIDE_MANAGER, null, 27);
  assert.equal(ok, false);
  assert.equal(res.code, 403);
});
