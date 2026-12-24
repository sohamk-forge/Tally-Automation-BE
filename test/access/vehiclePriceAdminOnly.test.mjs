// Setting a vehicle price is admin work. Opening the company is not enough: Staff, Accountant and
// IT-configured ("member") roles can all open it. Reads the local DB (company_members); writes nothing.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import pool from "../../src/db/index.js";
import { assertCompanyAdmin } from "../../src/middleware/companyAccess.middleware.js";

after(() => pool.end());

// A request that already passed the company-access step, so only the role is under test.
const asUser = (userId, companyId) => ({
  internalUserId: userId,
  companyAccess: { userId, ids: new Set([companyId]), byName: new Map(), idsByName: new Map() },
});
const fakeRes = () => {
  const res = { code: null, body: null };
  res.status = (c) => { res.code = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const run = async (userId, companyId) => {
  const res = fakeRes();
  const ok = await assertCompanyAdmin(asUser(userId, companyId), res, companyId);
  return { ok, res };
};

test("the company admin may set prices", async () => {
  const { ok, res } = await run(25, 23);
  assert.equal(ok, true);
  assert.equal(res.code, null);
});

test("a Staff user of the same company is refused", async () => {
  const { ok, res } = await run(34, 23);
  assert.equal(ok, false);
  assert.equal(res.code, 403);
  assert.match(res.body.message, /admin/i);
});

test("an IT-configured role is refused, even with the company open", async () => {
  const { ok, res } = await run(50, 23);
  assert.equal(ok, false);
  assert.equal(res.code, 403);
});

test("an admin of another company cannot set this company's prices", async () => {
  // user 30 is admin of company 27 only; their access set does not include 23
  const res = fakeRes();
  const req = asUser(30, 27);
  const ok = await assertCompanyAdmin(req, res, 23);
  assert.equal(ok, false);
  assert.equal(res.code, 403);
});

test("a user with no local profile is refused", async () => {
  const res = fakeRes();
  const ok = await assertCompanyAdmin({ companyAccess: { userId: 1, ids: new Set([23]) } }, res, 23);
  assert.equal(ok, false);
  assert.ok([401, 403].includes(res.code));
});
