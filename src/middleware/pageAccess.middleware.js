import Session from "supertokens-node/recipe/session/index.js";
import { getLocalUserId } from "../utils/getLocalUserId.js";
import { getCompanyMemberRole } from "../utils/companyMembers.js";
import { getEnabledPagesForRole } from "../utils/pagePermissions.js";
import { ruleFor, BRANCH_TAGGED, BRANCH_FILTERED_LISTS, ROW_TABLES } from "../config/pageRules.js";
import { getMemberPageAccess, isMemberOnly, rowBranch, branchForCashLedger } from "../services/memberPages.service.js";

/**
 * Page check for signed-in people, run before every /api route.
 *
 * - Connector API keys and internal calls have no session, so they pass through unchanged.
 * - Admin is never checked.
 * - "member" (IT-configured roles): default deny. Only the paths listed in config/pageRules.js are open,
 *   and only for the pages their roles grant. A grant limited to some branches opens only data of those
 *   branches: single records are checked, lists are filtered (req.branchScope), and pages without
 *   branch data need a company-wide grant.
 * - Accountant and Staff: today's page matrix, applied to listed paths only.
 */

const READ = new Set(["GET", "HEAD", "OPTIONS"]);

const deny = (res, message) =>
  res.status(403).json({ status: "error", success: false, code: "page_forbidden", message });

// The company a request is about: from the path, query, body or header. Null when none is named.
export const companyFromRequest = (req, path) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const query = req.query || {};
  // Paths that carry the company id: /companies/:id, /gst/auth/credentials/:id, /push/.../status/:id
  const fromPath = path.match(/\/(?:companies|credentials|status)\/(\d+)(?:\/|$)/)?.[1];
  const raw = fromPath ?? query.company_id ?? query.companyId ?? body.company_id ?? body.companyId ?? req.get("x-company-id");
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
};

// The branch a request names (query or body), or null.
const branchFromRequest = (req) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const query = req.query || {};
  const raw = query.branch_id ?? query.branchId ?? body.branch_id ?? body.branchId;
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
};

// need: "general" | "lookup" | [page keys]. viewable and editable are sets of page keys (Accountant and Staff).
const allowed = (need, level, viewable, editable) => {
  if (need === "general") return true;
  if (need === "lookup") return viewable.size > 0;
  const keys = level === "edit" ? editable : viewable;
  return need.some((key) => keys.has(key));
};

const onPath = (path, prefixes) => prefixes.some((p) => path === p || path.startsWith(p + "/"));

// Decides a member's request. Returns { ok, scope, message }. scope: null = all branches, else branch ids.
const memberDecision = async ({ req, path, need, level, access, companyId }) => {
  if (need === "general") return { ok: true, scope: null };
  // Lookups are company master data (ledger names, bank names): anyone with a page may read them,
  // branch-limited or not. Branch data is still checked on its own routes.
  if (need === "lookup") {
    const any = [...access.values()].some((a) => a.viewAll || a.viewBranches.length > 0);
    return any ? { ok: true, scope: null } : { ok: false, message: "Your role does not include this page" };
  }

  const pages = need;
  const companyWide = pages.some((key) => {
    const g = access.get(key);
    return g && (level === "edit" ? g.editAll : g.viewAll);
  });
  if (companyWide) return { ok: true, scope: null };

  const branchIds = new Set();
  for (const key of pages) {
    const g = access.get(key);
    if (g) (level === "edit" ? g.editBranches : g.viewBranches).forEach((b) => branchIds.add(b));
  }
  if (!branchIds.size) return { ok: false, message: "Your role does not include this page" };

  // A Tally voucher carries no branch, only ledger names. A branch-limited person may post one only when
  // its cash ledger is the Tally cash ledger of one of their branches.
  const postsCash = path === "/api/v1/voucher/create" || /^\/api\/v1\/cash-vouchers\/[^/]+\/push$/.test(path);
  if (req.method === "POST" && postsCash) {
    // Banking, ledger and invoice users post company vouchers; only cash-only roles are tied to a cash ledger.
    const companyVoucherUser = ["banking", "ledgers", "invoices", "sales_invoices"].some((k) => {
      const g = access.get(k);
      return g && (g.editAll || g.editBranches.length > 0);
    });
    if (companyVoucherUser) return { ok: true, scope: null };
    const match = await branchForCashLedger(companyId, req.body?.bank_ledger, [...branchIds]);
    return match
      ? { ok: true, scope: [match] }
      : { ok: false, message: "This Tally cash ledger is not one of your branches" };
  }

  // Pages without branch data (banking, ledgers, invoices, GST) work for the role as company data.
  if (!onPath(path, BRANCH_TAGGED)) return { ok: true, scope: null };

  // A branch named in the request must be one of theirs.
  let named = branchFromRequest(req);
  if (named === null && path === "/api/receipts" && req.body?.booking_id) {
    const found = await rowBranch("bookings", Number(req.body.booking_id), companyId);
    if (found !== undefined) named = found;
  }
  if (named !== null) {
    return branchIds.has(named)
      ? { ok: true, scope: [named] }
      : { ok: false, message: "This branch is not in your role" };
  }

  // A single record: its branch must be one of theirs.
  const row = ROW_TABLES.find(([re]) => re.test(path));
  if (row) {
    const id = Number(path.match(row[0])[1]);
    const branch = await rowBranch(row[1], id, companyId);
    if (branch === undefined) return { ok: true, scope: null }; // not found: the route answers 404
    if (branch === null || !branchIds.has(branch)) {
      return { ok: false, message: "This record belongs to another branch" };
    }
    return { ok: true, scope: null };
  }

  // A list: the route filters it by the branches they hold.
  if (req.method === "GET" && BRANCH_FILTERED_LISTS.includes(path)) {
    return { ok: true, scope: [...branchIds] };
  }
  if (req.method !== "GET") return { ok: false, message: "Choose a branch first" };
  return { ok: false, message: "This list is available to company-wide roles only" };
};

export const requirePageAccess = async (req, res, next) => {
  try {
    // Runs before the routes, which is where a session is normally loaded. Load it here, without
    // refusing: no session simply means a connector key or internal call.
    if (!req.session) {
      try {
        req.session = await Session.getSession(req, res, { sessionRequired: false });
      } catch {
        req.session = undefined;
      }
    }
    if (!req.session) return next();

    const path = req.originalUrl.split("?")[0];
    // Our internal admin API: guarded by requirePlatformAdmin, not by a company's page rules.
    if (path.startsWith("/api/admin/")) return next();
    const rule = ruleFor(path);
    const level = READ.has(req.method) ? "view" : "edit";
    const need = rule ? (level === "view" ? rule[0] : rule[1]) : null;

    const userId = await getLocalUserId(req.session.getUserId());
    if (!userId) return next();

    const companyId = companyFromRequest(req, path);
    if (!companyId) {
      // No company named: a member-only person may use only the general paths.
      if (!rule || need === "general") return next();
      if (await isMemberOnly(userId)) return deny(res, "Choose a company first");
      return next();
    }

    const role = await getCompanyMemberRole(userId, companyId);
    if (!role || role === "admin") return next();

    if (role === "member") {
      if (!rule) return deny(res, "Your role does not include this area");
      const access = await getMemberPageAccess(userId, companyId);
      const decision = await memberDecision({ req, path, need, level, access, companyId });
      if (!decision.ok) return deny(res, decision.message);
      req.branchScope = decision.scope;
      return next();
    }

    // Accountant and Staff: their page matrix, on listed paths only.
    if (!rule) return next();
    const enabled = new Set(await getEnabledPagesForRole(companyId, role));
    return allowed(need, level, enabled, enabled)
      ? next()
      : deny(res, "Your admin has turned this page off for your role");
  } catch (err) {
    return next(err);
  }
};
