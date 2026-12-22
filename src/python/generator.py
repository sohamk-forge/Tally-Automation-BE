import json
import sys
import os
from xml.etree.ElementTree import Element, SubElement, tostring
from xml.dom import minidom

# =========================================
# READ JSON
# =========================================
if len(sys.argv) >= 2 and sys.argv[1].endswith(".json"):
    with open(sys.argv[1], encoding="utf-8") as f:
        invoice = json.load(f)
else:
    # Node (xmlGenerator.js) writes JSON to stdin as UTF-8, but Python's
    # sys.stdin defaults to the OS locale encoding (cp1252 on Windows), not
    # UTF-8 — silently mangling any non-ASCII character (e.g. an en-dash in
    # a stock item name) into mojibake by the time it reaches Tally.
    sys.stdin.reconfigure(encoding="utf-8")
    invoice = json.loads(sys.stdin.read())

# Debug prints below go to stderr as plain text — without this they hit the
# same default-encoding problem stdin had, garbling any non-ASCII character
# in the console log even though (after the fix above/below) the actual
# data and the real XML output are both correct.
sys.stderr.reconfigure(encoding="utf-8")

# =========================================
# COMPANY
# =========================================
COMPANY_NAME = invoice.get("company") or invoice.get("company_name", "")

# =========================================
# DYNAMIC LEDGER NAMES
# =========================================
purchase_ledger = invoice.get("purchase_ledger", "")
cgst_ledger = invoice.get("cgst_ledger", "")
sgst_ledger = invoice.get("sgst_ledger", "")
igst_ledger = invoice.get("igst_ledger", "")
tds_ledger         = invoice.get("tds_ledger",         "")
cess_ledger        = invoice.get("cess_ledger",        "")
rounded_off_ledger = invoice.get("rounded_off_ledger", "")

# =========================================
# DEBUG: Print ledger mappings
# =========================================
print("=" * 50, file=sys.stderr)
print("LEDGER MAPPINGS:", file=sys.stderr)
print(f"  purchase_ledger    : '{purchase_ledger}'", file=sys.stderr)
print(f"  cgst_ledger        : '{cgst_ledger}'", file=sys.stderr)
print(f"  sgst_ledger        : '{sgst_ledger}'", file=sys.stderr)
print(f"  igst_ledger        : '{igst_ledger}'", file=sys.stderr)
print(f"  tds_ledger         : '{tds_ledger}'", file=sys.stderr)
print(f"  cess_ledger        : '{cess_ledger}'", file=sys.stderr)
print(f"  rounded_off_ledger : '{rounded_off_ledger}'", file=sys.stderr)
print("=" * 50, file=sys.stderr)

# =========================================
# DATE - YYYYMMDD (Tally format)
# =========================================
def parse_date(d):
    if not d:
        return ""
    d = str(d).strip()

    if "-" in d or "/" in d:
        parts = d.replace("/", "-").split("-")
        if len(parts) == 3:
            if len(parts[0]) == 2:      # DD-MM-YYYY
                day, mon, yr = parts[0], parts[1], parts[2]
            elif len(parts[0]) == 4:    # YYYY-MM-DD
                yr, mon, day = parts[0], parts[1], parts[2]
            return f"{yr}{mon}{day}"    # → 20260310

    if len(d) == 8 and d.isdigit():     # already YYYYMMDD
        return d

    return d

date     = parse_date(invoice.get("invoice_date", ""))
ref_date = parse_date(invoice.get("reference_date", invoice.get("invoice_date", "")))

# =========================================
# VOUCHER FIELDS
# =========================================
invoice_no     = invoice.get("invoice_no", "")
reference      = invoice.get("reference", invoice_no)
party_name     = invoice.get("vendor_name", "")
party_gstin    = invoice.get("vendor_gstin") or invoice.get("gstin") or ""

# =========================================
# PARTY STATE / COUNTRY / PLACE OF SUPPLY
# =========================================
GST_STATE_MAP = {
    "01": "Jammu & Kashmir", "02": "Himachal Pradesh", "03": "Punjab",
    "04": "Chandigarh", "05": "Uttarakhand", "06": "Haryana",
    "07": "Delhi", "08": "Rajasthan", "09": "Uttar Pradesh",
    "10": "Bihar", "11": "Sikkim", "12": "Arunachal Pradesh",
    "13": "Nagaland", "14": "Manipur", "15": "Mizoram",
    "16": "Tripura", "17": "Meghalaya", "18": "Assam",
    "19": "West Bengal", "20": "Jharkhand", "21": "Odisha",
    "22": "Chhattisgarh", "23": "Madhya Pradesh", "24": "Gujarat",
    "26": "Dadra & Nagar Haveli and Daman & Diu",
    "27": "Maharashtra", "29": "Karnataka", "30": "Goa",
    "31": "Lakshadweep", "32": "Kerala", "33": "Tamil Nadu",
    "34": "Puducherry", "35": "Andaman & Nicobar Islands",
    "36": "Telangana", "37": "Andhra Pradesh", "38": "Ladakh",
    "97": "Other Territory",
}

party_state = (
    invoice.get("vendor_state")
    or invoice.get("customer_state")
    or invoice.get("state")
    or ""
)

party_country = (
    invoice.get("vendor_country")
    or invoice.get("customer_country")
    or invoice.get("country")
    or "India"
)

if not party_state and party_gstin:
    party_state = GST_STATE_MAP.get(party_gstin[:2], "")

# Fallback: no GSTIN on the invoice -> state code from the GSTIN stored on
# the vendor's Tally ledger (worker passes it as ledger_gstin).
if not party_state and invoice.get("ledger_gstin"):
    party_state = GST_STATE_MAP.get(str(invoice.get("ledger_gstin"))[:2], "")

# Purchase: place of supply is where the goods are delivered = OUR (the buyer's)
# state, not the supplier's. STATENAME above stays the supplier's state; Tally
# compares the two to pick IGST vs CGST/SGST.
company_state = (
    invoice.get("company_state")
    or GST_STATE_MAP.get(str(invoice.get("company_gstin") or "")[:2], "")
)
place_of_supply = invoice.get("place_of_supply") or company_state or party_state or ""

narration = invoice.get(
    "narration",
    f"Being purchase from {party_name} vide invoice {invoice_no} dated {invoice.get('invoice_date', '')}"
)

print(f"PARTY GSTIN      = {party_gstin}", file=sys.stderr)
print(f"PARTY STATE      = {party_state}", file=sys.stderr)
print(f"PARTY COUNTRY    = {party_country}", file=sys.stderr)
print(f"PLACE OF SUPPLY  = {place_of_supply}", file=sys.stderr)

# =========================================
# AMOUNTS
# =========================================
line_items      = invoice.get("line_items", [])
purchase_amount = round(sum(float(i.get("amount", 0)) for i in line_items), 2)
cgst_amount     = round(float(invoice.get("cgst_amount", 0)), 2)
sgst_amount     = round(float(invoice.get("sgst_amount", 0)), 2)
igst_amount     = round(float(invoice.get("igst_amount", 0)), 2)
tds_amount      = round(float(invoice.get("tds_amount",  0)), 2)
cess_amount     = round(float(invoice.get("cess_amount", 0)), 2)
grand_total     = round(float(invoice.get("grand_total", 0)), 2)

calculated = round(purchase_amount + cgst_amount + sgst_amount + igst_amount, 2)
round_off  = round(grand_total - calculated, 2)

# =========================================
# HELPER
# =========================================
def sub(parent, tag, text=""):
    el = SubElement(parent, tag)
    if text:
        el.text = str(text)
    return el

# =========================================
# BUILD XML
# =========================================
envelope = Element("ENVELOPE")

# The worker supplies the stock master's verified batch setting per item.
# Only vouchers containing a batch-enabled item use the new import envelope.
# A mixed voucher has one envelope, with allocations only on its batch lines.
has_batch_items = any(item.get("batchwise_enabled") is True for item in line_items)
header = sub(envelope, "HEADER")
body = None
if has_batch_items:
    sub(header, "TALLYREQUEST", "Import Data")
    body = sub(envelope, "BODY")
    imp = sub(body, "IMPORTDATA")
    request_desc = sub(imp, "REQUESTDESC")
    sub(request_desc, "REPORTNAME", "Vouchers")
    sv = sub(request_desc, "STATICVARIABLES")
    sub(sv, "SVCURRENTCOMPANY", COMPANY_NAME)
    request_data = sub(imp, "REQUESTDATA")
    tm = sub(request_data, "TALLYMESSAGE")
else:
    # Original non-batch purchase XML, unchanged.
    sub(header, "VERSION",      "1")
    sub(header, "TALLYREQUEST", "Import")
    sub(header, "TYPE",         "Data")
    sub(header, "ID",           "Vouchers")
    body = sub(envelope, "BODY")
    desc = sub(body, "DESC")
    sv = sub(desc, "STATICVARIABLES")
    sub(sv, "SVVCHIMPORTFORMAT", "XML")
    sub(sv, "SVCURRENTCOMPANY",  COMPANY_NAME)
    tm = sub(desc, "TALLYMESSAGE")

tm.set("xmlns:UDF", "TallyUDF")
vch = sub(tm, "VOUCHER")
vch.set("VCHTYPE", "Purchase")
vch.set("ACTION",  "Create")
if has_batch_items:
    vch.set("OBJVIEW", "Invoice Voucher View")

sub(vch, "DATE",                        date)
sub(vch, "VCHSTATUSDATE",               date)
sub(vch, "REFERENCEDATE",               ref_date)
sub(vch, "VOUCHERTYPENAME",             "Purchase")
# Only sent when the app assigned one (a Manual / Automatic (Manual Override) Purchase type);
# an Automatic type is left to Tally. The supplier's invoice number stays in REFERENCE.
_voucher_number = str(invoice.get("voucher_number") or "").strip()
if _voucher_number:
    sub(vch, "VOUCHERNUMBER", _voucher_number)
sub(vch, "REFERENCE",                   reference)
sub(vch, "PARTYNAME",       party_name)
sub(vch, "PARTYLEDGERNAME", party_name)

# GSTIN
if party_gstin:
    sub(vch, "PARTYGSTIN", party_gstin)

# State
if party_state:
    sub(vch, "STATENAME", party_state)

# Country
if party_country:
    sub(vch, "COUNTRYOFRESIDENCE", party_country)

# Place of Supply
if place_of_supply:
    sub(vch, "PLACEOFSUPPLY", place_of_supply)

if has_batch_items:
    sub(vch, "PARTYMAILINGNAME", party_name)
    if invoice.get("company_gstin"):
        sub(vch, "CMPGSTIN", invoice["company_gstin"])
        sub(vch, "CONSIGNEEGSTIN", invoice["company_gstin"])
    if company_state:
        sub(vch, "CMPGSTSTATE", company_state)
        sub(vch, "CONSIGNEESTATENAME", company_state)
    sub(vch, "BASICBUYERNAME", COMPANY_NAME)
    sub(vch, "PERSISTEDVIEW", "Invoice Voucher View")
    sub(vch, "VCHENTRYMODE", "Item Invoice")
    # Respect existing voucher-numbering logic and do not force auto numbering.
    # Do not infer the party's GST registration type or ITC eligibility.
    if invoice.get("gst_registration_type"):
        sub(vch, "GSTREGISTRATIONTYPE", invoice["gst_registration_type"])
    if invoice.get("is_eligible_for_itc") in ("Yes", "No"):
        sub(vch, "ISELIGIBLEFORITC", invoice["is_eligible_for_itc"])
sub(vch, "ISINVOICE", "Yes")
sub(vch, "NARRATION", narration)

# =========================================
# INVENTORY ENTRIES
# =========================================
for item in line_items:
    # FIXED: Use item_name or name (both supported)
    name   = item.get("item_name") or item.get("name", "")
    qty    = float(item.get("qty", 1))
    unit               = item.get("unit", "") 
    rate   = float(item.get("rate") or 0)
    amount = float(item.get("amount") or 0)
    # The review page sends rate 0 when the rate box was left empty, and
    # Tally then shows a blank rate. Derive it from amount / qty instead.
    if rate == 0 and qty > 0 and amount != 0:
        rate = round(amount / qty, 4)
    # FIXED: Use item ledger or purchase_ledger
    ledger = item.get("ledger") or purchase_ledger
    godown = item.get("godown_name") or invoice.get("godown_name") or ""

    # DEBUG: Print item details
    print("=" * 50, file=sys.stderr)
    print(f"ITEM NAME = {name}", file=sys.stderr)
    print(f"LEDGER = {ledger}", file=sys.stderr)
    print(f"DATE = {date}", file=sys.stderr)
    print(f"QTY = {qty}, RATE = {rate}, AMOUNT = {amount}", file=sys.stderr)
    print("=" * 50, file=sys.stderr)

    ail = sub(vch, "ALLINVENTORYENTRIES.LIST")
    sub(ail, "STOCKITEMNAME",    name)
    if item.get("batchwise_enabled") is True:
        sub(ail, "GSTRATEINFERAPPLICABILITY", "As per Masters/Company")
        sub(ail, "GSTHSNINFERAPPLICABILITY", "As per Masters/Company")
    sub(ail, "ISDEEMEDPOSITIVE", "Yes")
    # With no unit, "1560.0/" and "1.0 " are malformed and Tally drops the rate;
    # send them without the unit part so Tally uses the item's own unit.
    sub(ail, "RATE",             f"{rate}/{unit}" if unit else f"{rate}")
    sub(ail, "AMOUNT",           str(-amount))
    sub(ail, "ACTUALQTY",        f"{qty} {unit}".strip())
    sub(ail, "BILLEDQTY",        f"{qty} {unit}".strip())

    # Line-level narration -> the item's Description in Tally
    # (BASICUSERDESCRIPTION.LIST); one element per line of text.
    item_narration = str(item.get("narration") or "").strip()
    if item_narration:
        desc = sub(ail, "BASICUSERDESCRIPTION.LIST")
        desc.set("TYPE", "String")
        for text_line in item_narration.splitlines():
            if text_line.strip():
                sub(desc, "BASICUSERDESCRIPTION", text_line.strip())

    if item.get("batchwise_enabled") is True:
        batches = item.get("batch_allocations") or []
        if not batches:
            raise ValueError(f"Batch allocations required for {name}")
        for batch in batches:
            allocation = sub(ail, "BATCHALLOCATIONS.LIST")
            sub(allocation, "GODOWNNAME", batch["godown_name"])
            sub(allocation, "BATCHNAME", batch["batch_no"])
            sub(allocation, "DESTINATIONGODOWNNAME", batch["godown_name"])
            sub(allocation, "AMOUNT", f"{-float(batch['amount']):.2f}")
            sub(allocation, "ACTUALQTY", f"{batch['qty']} {unit}".strip())
            sub(allocation, "BILLEDQTY", f"{batch['qty']} {unit}".strip())
    elif godown:
        sub(ail, "GODOWNNAME", godown)

    aa = sub(ail, "ACCOUNTINGALLOCATIONS.LIST")
    sub(aa, "LEDGERNAME",       ledger)
    sub(aa, "ISDEEMEDPOSITIVE", "Yes")
    sub(aa, "AMOUNT",           str(-amount))

# =========================================
# LEDGER ENTRIES
# =========================================

# Party (Credit)
plel = sub(vch, "LEDGERENTRIES.LIST")
sub(plel, "LEDGERNAME",       party_name)
sub(plel, "ISDEEMEDPOSITIVE", "No")
sub(plel, "ISPARTYLEDGER",    "Yes")
sub(plel, "AMOUNT",           str(grand_total))

# CGST (Debit)
if cgst_amount > 0:
    lel = sub(vch, "LEDGERENTRIES.LIST")
    sub(lel, "LEDGERNAME",       cgst_ledger)
    sub(lel, "ISDEEMEDPOSITIVE", "Yes")
    sub(lel, "AMOUNT",           str(-cgst_amount))

# SGST (Debit)
if sgst_amount > 0:
    lel = sub(vch, "LEDGERENTRIES.LIST")
    sub(lel, "LEDGERNAME",       sgst_ledger)
    sub(lel, "ISDEEMEDPOSITIVE", "Yes")
    sub(lel, "AMOUNT",           str(-sgst_amount))

# IGST (Debit)
if igst_amount > 0:
    lel = sub(vch, "LEDGERENTRIES.LIST")
    sub(lel, "LEDGERNAME",       igst_ledger)
    sub(lel, "ISDEEMEDPOSITIVE", "Yes")
    sub(lel, "AMOUNT",           str(-igst_amount))

# TDS (Debit - assuming it's an expense/asset)
if tds_amount > 0 and tds_ledger:
    lel = sub(vch, "LEDGERENTRIES.LIST")
    sub(lel, "LEDGERNAME",       tds_ledger)
    sub(lel, "ISDEEMEDPOSITIVE", "Yes")
    sub(lel, "AMOUNT",           str(-tds_amount))

# CESS (Debit)
if cess_amount > 0 and cess_ledger:
    lel = sub(vch, "LEDGERENTRIES.LIST")
    sub(lel, "LEDGERNAME",       cess_ledger)
    sub(lel, "ISDEEMEDPOSITIVE", "Yes")
    sub(lel, "AMOUNT",           str(-cess_amount))

# Round Off
if abs(round_off) >= 0.01:
    lel = sub(vch, "LEDGERENTRIES.LIST")
    sub(lel, "LEDGERNAME",       rounded_off_ledger)
    sub(lel, "ISDEEMEDPOSITIVE", "Yes")
    sub(lel, "AMOUNT",           str(-round_off))

# =========================================
# OUTPUT
# =========================================
raw    = tostring(envelope, encoding="unicode")
parsed = minidom.parseString(raw)
pretty = parsed.toprettyxml(indent=" ")

# Remove XML declaration if present (Tally doesn't like it)
if pretty.startswith('<?xml'):
    pretty = pretty.split('\n', 1)[1]

if len(sys.argv) >= 3:
    with open(sys.argv[2], "w", encoding="utf-8") as f:
        f.write(pretty)
    print(f"✅ XML saved to: {sys.argv[2]}", file=sys.stderr)
else:
    # xmlGenerator.js's default invocation (no file args) lands here — a
    # plain text-mode sys.stdout.write() picks up whatever encoding Python
    # defaulted stdout to for this pipe (not UTF-8, unlike the file-write
    # branch above, which explicitly says encoding="utf-8"). Any non-ASCII
    # character (e.g. "Ø395 CLUTCH COVER DIA 395") silently became a
    # replacement character here, well after stdin was already correctly
    # decoded — the loss was on the way OUT, not in. Writing explicit UTF-8
    # bytes through the raw buffer sidesteps stdout's text-mode encoding
    # entirely, matching the file-write branch and sales_generator.py's
    # already-correct pattern.
    sys.stdout.buffer.write(pretty.encode("utf-8"))