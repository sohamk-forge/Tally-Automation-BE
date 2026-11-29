"""BILLALLOCATIONS.LIST generation in VoucherGenerator.py.

Run: python -m unittest discover -s tests/python
"""
import copy
import importlib.util
import json
import subprocess
import sys
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "src" / "python" / "VoucherGenerator.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures"


def load_module():
    spec = importlib.util.spec_from_file_location("voucher_generator_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_payload(name):
    return json.loads((FIXTURES / f"{name}.payload.json").read_text(encoding="utf-8"))


def golden(name):
    return (FIXTURES / f"{name}.golden.xml").read_bytes().replace(b"\r\n", b"\n")


def run_cli(payload):
    out = subprocess.run(
        [sys.executable, str(SCRIPT), json.dumps(payload)],
        capture_output=True,
        check=True,
    ).stdout
    # Only line endings are normalised (Windows text-mode stdout / git autocrlf);
    # the generator output itself is fully deterministic.
    return out.replace(b"\r\n", b"\n")


def generate(payload):
    return load_module().VoucherGenerator(payload).generate_xml()


def party_entry(xml, ledger_name):
    root = ET.fromstring(xml.encode("utf-8"))
    for entry in root.iter("ALLLEDGERENTRIES.LIST"):
        if entry.findtext("LEDGERNAME") == ledger_name:
            return entry
    raise AssertionError(f"no ledger entry for {ledger_name}")


def bill_blocks(entry):
    return [
        [(child.tag, child.text) for child in block]
        for block in entry.findall("BILLALLOCATIONS.LIST")
    ]


class GoldenOutputTest(unittest.TestCase):
    """No allocations -> XML byte-identical to the pre-change generator."""

    def test_single_receipt_cli_unchanged(self):
        self.assertEqual(run_cli(load_payload("receipt_single")), golden("receipt_single"))

    def test_club_receipt_cli_unchanged(self):
        self.assertEqual(run_cli(load_payload("receipt_club")), golden("receipt_club"))

    def test_import_does_not_run_cli_and_matches_golden(self):
        # print() adds the trailing newline in CLI mode.
        xml = generate(load_payload("receipt_single")) + "\n"
        self.assertEqual(xml.encode("utf-8"), golden("receipt_single"))

    def test_empty_allocation_list_is_also_unchanged(self):
        payload = load_payload("receipt_single")
        payload["ledgers"][0]["bill_allocations"] = []
        self.assertEqual(run_cli(payload), golden("receipt_single"))


class BillAllocationTest(unittest.TestCase):

    def test_two_agst_ref_lines(self):
        payload = load_payload("receipt_single")
        payload["ledgers"][0]["bill_allocations"] = [
            {"type": "Agst Ref", "name": "INV-101", "amount": 2000},
            {"type": "Agst Ref", "name": "INV-105", "amount": 8000},
        ]
        entry = party_entry(generate(payload), "Acme Traders")
        self.assertEqual(bill_blocks(entry), [
            [("NAME", "INV-101"), ("BILLTYPE", "Agst Ref"), ("AMOUNT", "2000.00")],
            [("NAME", "INV-105"), ("BILLTYPE", "Agst Ref"), ("AMOUNT", "8000.00")],
        ])
        # Blocks follow the line's own AMOUNT.
        tags = [child.tag for child in entry]
        self.assertEqual(tags.index("AMOUNT") + 1, tags.index("BILLALLOCATIONS.LIST"))
        # Bank line untouched.
        self.assertEqual(bill_blocks(party_entry(generate(payload), "HDFC Bank")), [])

    def test_mixed_agst_ref_and_on_account(self):
        payload = load_payload("receipt_single")
        payload["ledgers"][0]["bill_allocations"] = [
            {"type": "Agst Ref", "name": "INV-101", "amount": 2000},
            {"type": "New Ref", "name": "ADV-1", "amount": 500.5},
            {"type": "On Account", "amount": 7499.5},
        ]
        entry = party_entry(generate(payload), "Acme Traders")
        self.assertEqual(bill_blocks(entry), [
            [("NAME", "INV-101"), ("BILLTYPE", "Agst Ref"), ("AMOUNT", "2000.00")],
            [("NAME", "ADV-1"), ("BILLTYPE", "New Ref"), ("AMOUNT", "500.50")],
            [("BILLTYPE", "On Account"), ("AMOUNT", "7499.50")],
        ])

    def test_amount_takes_sign_of_party_line(self):
        payload = load_payload("receipt_single")
        payload["ledgers"][0]["amount"] = -10000
        payload["ledgers"][0]["bill_allocations"] = [
            {"type": "Agst Ref", "name": "INV-101", "amount": 10000},
        ]
        entry = party_entry(generate(payload), "Acme Traders")
        self.assertEqual(bill_blocks(entry), [
            [("NAME", "INV-101"), ("BILLTYPE", "Agst Ref"), ("AMOUNT", "-10000.00")],
        ])

    def test_club_each_party_line_gets_its_own(self):
        payload = copy.deepcopy(load_payload("receipt_club"))
        payload["ledgers"][0]["bill_allocations"] = [
            {"type": "Agst Ref", "name": "INV-101", "amount": 2500.5},
        ]
        payload["ledgers"][1]["bill_allocations"] = [
            {"type": "On Account", "amount": 1500},
        ]
        xml = generate(payload)
        self.assertEqual(bill_blocks(party_entry(xml, "Acme Traders")), [
            [("NAME", "INV-101"), ("BILLTYPE", "Agst Ref"), ("AMOUNT", "2500.50")],
        ])
        self.assertEqual(bill_blocks(party_entry(xml, "Beta Stores")), [
            [("BILLTYPE", "On Account"), ("AMOUNT", "1500.00")],
        ])
        self.assertEqual(bill_blocks(party_entry(xml, "HDFC Bank")), [])


if __name__ == "__main__":
    unittest.main()
