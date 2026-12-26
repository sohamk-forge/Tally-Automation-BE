/**
 * Which page each API path belongs to. The server checks these before any route runs.
 *
 * Each entry is [path prefix, read rule, write rule]. Reads are GET/HEAD; everything else is a write.
 * A rule is one of:
 *   "general"   any signed-in person of the company (their own profile, company list, status checks)
 *   "lookup"    anyone who may open at least one business page (non-sensitive lists such as bank names)
 *   [keys]      the person needs one of these pages (view for reads, edit for writes)
 *
 * The longest matching prefix wins. A path with no entry is refused for the "member" role
 * (new role model, default deny). Admin is never checked. Accountant and Staff are checked against
 * their page matrix only on paths listed here.
 *
 * When you add a route, add its line here, or the new "member" roles cannot reach it.
 */
const G = "general";
const L = "lookup"; // any business page; used only for non-sensitive lists such as bank names

export const PAGE_RULES = [
  // Everyone signed in
  ["/api/db", G, G],
  ["/api/account", G, G],
  ["/api/email-verification", G, G],
  ["/api/it", G, G], // the IT console checks IT membership itself
  ["/api/companies", G, ["sync"]], // listing and own company are general; changing a company is admin work
  ["/api/branches", G, ["sync"]],
  ["/api/service-bays", G, G],
  ["/api/sync/health", G, G],
  ["/api/sync/active", G, G],
  ["/api/connector", G, ["sync"]], // generating a pairing key is admin work
  ["/api/connector-auth", G, ["sync"]],
  ["/api/invites", G, ["sync"]],
  ["/api/users", G, ["sync"]],
  ["/health/upstreams", G, G],

  // Company settings and Tally sync
  ["/api/sync", ["sync", "inventory"], ["sync", "inventory"]], // inventory screen triggers a stock refresh
  ["/api/pull", ["sync", "inventory"], ["sync"]], // stock alerts on the inventory screen
  ["/api/connector-installer", ["sync"], ["sync"]],
  ["/api/group-summary-dr", ["ledgers", "dashboard"], ["ledgers"]],
  ["/api/group-summary-cr", ["ledgers", "dashboard"], ["ledgers"]],
  ["/api/voucher-types", L, ["sync"]],

  // Shared lookups used by several pages
  ["/api/banks", L, L],
  ["/api/units", L, ["inventory"]],
  ["/api/all-ledger-details", L, ["ledgers"]],
  ["/api/godown-stock", ["inventory", "sales_invoices", "invoices", "challans"], ["inventory"]],
  ["/api/v1/party-bills", ["banking", "invoices", "ledgers"], ["banking", "invoices"]],
  ["/api/purchase-sales-ledgers", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook", "purchase_excel"], ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook", "purchase_excel"]],
  ["/api/purchase-ledgers", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook", "purchase_excel"], ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook", "purchase_excel"]],
  ["/api/sales-ledgers", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook"], ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook"]],

  // Customers and vehicles
  ["/api/accessories", ["customer_onboarding", "sales_dashboard", "delivery_tracker"], ["sync"]],
  ["/api/vehicle-models", ["customer_onboarding", "sales_dashboard", "delivery_tracker"], ["sync"]],
  ["/api/vehicle-prices", ["customer_onboarding", "sales_dashboard", "delivery_tracker"], G], // saving a price is checked in the route: branch manager only
  ["/api/vehicle-stock", ["customer_onboarding", "sales_dashboard", "delivery_tracker"], ["sync"]],
  ["/api/finance-schemes", ["customer_onboarding", "sales_dashboard", "delivery_tracker"], ["sync"]],
  ["/api/customers", ["customer_onboarding", "delivery_tracker", "sales_dashboard"], ["customer_onboarding"]],
  ["/api/bookings", ["customer_onboarding", "delivery_tracker", "sales_dashboard"], ["customer_onboarding", "delivery_tracker"]],
  ["/api/exchange-bikes", ["exchanges"], ["exchanges"]],
  ["/api/brokers", ["exchanges"], ["exchanges"]],
  ["/api/vehicle-gate-passes", ["delivery_tracker"], ["delivery_tracker"]],

  // Cash, UPI and daybook
  ["/api/v1/cash-vouchers", ["cash_receipt", "upi_payment", "daybook"], ["cash_receipt", "upi_payment"]],
  ["/api/receipts", ["cash_receipt", "upi_payment", "daybook"], ["cash_receipt", "upi_payment"]],

  // Ledgers, banking and groups
  ["/api/ledgers", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook"], ["ledgers"]],
  ["/api/ledger-vouchers", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook"], ["ledgers"]],
  ["/api/ledger-mapping", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook", "purchase_excel"], ["ledgers", "invoices", "sales_invoices"]],
  ["/api/sales-ledger-mapping", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook"], ["ledgers", "sales_invoices"]],
  ["/api/purchase-ledger", ["invoices", "po", "purchase_excel"], ["ledgers", "invoices"]],
  ["/api/sales-ledger", ["sales_invoices"], ["ledgers", "sales_invoices"]],
  ["/api/all-ledger-details", ["ledgers"], ["ledgers"]],
  ["/api/all-parent-groups", ["ledgers"], ["ledgers"]],
  ["/api/parent-groups", ["ledgers", "banking", "invoices", "sales_invoices", "challans", "po", "quotation", "cash_receipt", "upi_payment", "daybook"], ["ledgers"]],
  ["/api/payable-debtors", ["ledgers", "banking", "invoices", "sales_invoices"], ["ledgers"]],
  ["/api/profit-loss", ["ledgers", "dashboard", "sales_dashboard"], ["ledgers"]],
  ["/api/bank-interest-summary", ["banking"], ["banking"]],
  ["/api/group-summary-bank", ["banking", "ledgers"], ["banking"]],
  ["/api/push-bank", ["banking"], ["banking"]],
  ["/api/push-od-bank", ["banking"], ["banking"]],
  ["/api/banking-settings", ["banking"], ["banking"]],
  ["/api/pdf-service", ["banking", "invoices"], ["banking", "invoices"]], // bank statement uploads

  // Inventory and purchase
  ["/api/godowns", ["inventory", "challans", "invoices", "sales_invoices", "purchase_excel"], ["inventory"]],
  ["/api/stock", ["inventory", "challans", "invoices", "sales_invoices", "po", "quotation", "purchase_excel"], ["inventory"]],
  ["/api/sales-items", ["sales_invoices", "quotation", "challans"], ["sales_invoices"]],
  ["/api/push-stock-item", ["inventory", "invoices", "sales_invoices"], ["inventory", "invoices", "sales_invoices"]],
  ["/api/bulk-stock-upload", ["inventory"], ["inventory"]],
  ["/api/invoice", ["invoices", "po", "sales_invoices", "purchase_excel"], ["invoices", "po", "sales_invoices", "purchase_excel"]],
  ["/api/gst/auth/credentials", ["gst_recon", "invoices", "sales_invoices"], ["gst_recon"]], // GSTIN on invoice headers
  ["/api/invoices", ["invoices", "po", "sales_invoices", "purchase_excel"], ["invoices", "po", "sales_invoices", "purchase_excel"]],
  ["/api/ocr", ["invoices"], ["invoices"]], // uploaded purchase bills
  ["/api/bulk-purchase-upload", ["purchase_excel"], ["purchase_excel"]],
  ["/api/purchase-validation", ["po", "purchase_excel"], ["po", "purchase_excel"]],
  ["/api/vendor-gstin-mapping", ["purchase_excel"], ["purchase_excel"]],

  // Sales
  ["/api/vehicle-sales", ["sales_invoices"], ["sales_invoices"]],
  ["/api/sales-invoices", ["sales_invoices", "invoices"], ["sales_invoices"]],
  ["/api/sales-invoice-delete", ["sales_invoices"], ["sales_invoices"]],
  ["/api/bulk-sales-upload", ["sales_invoices"], ["sales_invoices"]],
  ["/api/bulk-sales-upload-v2", ["sales_invoices"], ["sales_invoices"]],

  // GST filing
  ["/api/gst", ["gst_recon"], ["gst_recon"]],

  // Tally pushes (a voucher or push is allowed for the pages that create that kind of entry)
  ["/api/push", ["banking", "inventory", "invoices", "sales_invoices", "cash_receipt", "upi_payment", "ledgers", "challans", "quotation", "purchase_excel"],
    ["banking", "inventory", "invoices", "sales_invoices", "cash_receipt", "upi_payment", "ledgers", "challans", "quotation", "purchase_excel"]],
  ["/api/v1/voucher", ["cash_receipt", "upi_payment", "banking", "daybook", "ledgers", "sales_invoices", "invoices"], ["cash_receipt", "upi_payment", "banking"]],

  // Challans, quotations, proforma
  ["/api/v1/challan", ["challans", "sales_invoices", "ledgers"], ["challans"]],
  ["/api/v1/delivery-person", ["challans"], ["challans"]],
  ["/api/v1/site", ["challans", "sales_invoices"], ["challans"]],
  ["/api/v1/quotation", ["quotation", "sales_invoices", "ledgers"], ["quotation"]],
  ["/api/v1/proforma", ["quotation", "challans"], ["quotation"]],

  // Reports and dashboards
  ["/api/v1/sales", ["sales_invoices", "dashboard", "sales_dashboard"], ["sales_invoices"]],
  ["/api/v1/purchase", ["invoices", "po", "dashboard"], ["invoices"]],
  ["/api/v1/stock", ["inventory"], ["inventory"]],
  ["/api/v1/cash-bank-balance", ["banking", "daybook", "cash_receipt", "dashboard"], ["banking"]],
  ["/api/v1/trends", ["dashboard", "sales_dashboard"], ["dashboard"]],
  ["/api/v1/monthly-sales-trend", ["dashboard", "sales_dashboard"], ["dashboard"]],
  ["/api/v1/top-sales-ledgers", ["dashboard", "sales_dashboard"], ["dashboard"]],
  ["/api/v1/ledger-pdf", ["ledgers", "banking"], ["ledgers"]],

  // Service camera detections
["/api/cameras/detections", G, ["sync"]],
["/api/cameras/status", G, ["sync"]],

];

const SORTED = [...PAGE_RULES].sort((a, b) => b[0].length - a[0].length);

// Returns [readRule, writeRule] for a path, or null when no entry covers it.
export const ruleFor = (path) => {

  // Mechanic performance report
if (/^\/api\/jobs\/mechanic-performance\/?$/.test(path)) {
    return [G, []];
}

    // Service job list: route enforces role,
  // company, branch and cashier status restrictions.
  if (/^\/api\/jobs\/?$/.test(path)) {
    return [G, []];
  }

    // Service handover and gate pass.
  // Existing job-level authorization checks the role and branch.
  if (/^\/api\/jobs\/\d+\/(?:handover|exit|gate-pass(?:\/print)?)\/?$/.test(path)) {
    return [G, G];
}

  // Service module - payment confirmation
  if (/^\/api\/jobs\/\d+\/payment-received\/?$/.test(path)) {
    return [
      ["cash_receipt", "upi_payment"],
      ["cash_receipt", "upi_payment"]
    ];
  }

  // Exchanges: the trade-in approval screen works on bookings, so these paths also open for the Exchanges page.
  if (/^\/api\/bookings\/exchange-pending\/?$/.test(path)) {
    return [["exchanges"], ["exchanges"]];
  }
  if (/^\/api\/bookings\/\d+\/exchange-(approval|revision)\/?$/.test(path)) {
    return [["exchanges"], ["exchanges"]];
  }

  // Camera-based manual service entry confirmation
if (
    /^\/api\/cameras\/detections\/\d+\/confirm-entry\/?$/
        .test(path)
) {
    return [G, G];
}

// Admin-only camera number plate correction
if (/^\/api\/cameras\/detections\/\d+\/?$/.test(path)) {
    return [G, G];
}

  const hit = SORTED.find(
    ([prefix]) =>
      path === prefix || path.startsWith(prefix + "/")
  );

  return hit ? [hit[1], hit[2]] : null;
};

// Data that belongs to one branch. A person whose grant is only for some branches may use these pages,
// and only for their branches. Every other page needs a company-wide grant.
export const BRANCH_TAGGED = ["/api/vehicle-sales", "/api/bookings", "/api/receipts", "/api/customers", "/api/exchange-bikes", "/api/vehicle-gate-passes"];

// Exact list paths whose handler reads req.branchScope and filters by it.
export const BRANCH_FILTERED_LISTS = ["/api/bookings", "/api/receipts", "/api/receipts/accounts", "/api/customers/onboarding"];

// Single records: the table and the id in the path. The record's branch is checked against the grant.
// Order matters: the first match wins.
export const ROW_TABLES = [
  [/^\/api\/vehicle-sales\/bookings\/(\d+)/, "bookings"],
  [/^\/api\/vehicle-gate-passes\/by-booking\/(\d+)/, "bookings"],
  [/^\/api\/bookings\/(\d+)/, "bookings"],
  [/^\/api\/receipts\/(\d+)/, "receipts"],
  [/^\/api\/customers\/onboarding\/(\d+)/, "customers"],
  [/^\/api\/customers\/(\d+)/, "customers"],
  [/^\/api\/exchange-bikes\/stock\/(\d+)/, "exchange_bike_stock"],
  [/^\/api\/vehicle-gate-passes\/(\d+)/, "vehicle_gate_passes"],
];
