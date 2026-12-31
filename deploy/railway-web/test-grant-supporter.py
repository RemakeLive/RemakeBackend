"""Exercise the manual tool with an isolated operator home and fake receipts."""

import json
import runpy
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

TOOL = Path(__file__).with_name("grant-supporter.py")
OWNER = "u-00000000-0000-0000-0000-000000000001"
OTHER = "u-00000000-0000-0000-0000-000000000002"
PAYMENT = "fixture-payment-id"
DAY = 86_400


class Grants(unittest.TestCase):
    def test_beta_must_be_omitted_or_a_campaign(self):
        validate = runpy.run_path(str(TOOL))["validate"]
        request = dict(membership={}, owner=OWNER, provider="paypal",
                       payment_id=PAYMENT, beta_expires_at=None)
        validate(request)
        request["membership"] = {"beta": {"start": 0, "end": 10}}
        validate(request)
        request["membership"] = {"beta": None}
        with self.assertRaises(ValueError):
            validate(request)

    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.ledger = self.home / ".local/state/remakelive-studio/supporters.sqlite3"
        self.now = int(time.time())

    def grant(self, fail=False, **fields):
        request = dict(membership={}, owner=OWNER, provider="paypal",
                       payment_id=PAYMENT, beta_expires_at=None)
        request.update(fields)
        result = subprocess.run(
            [sys.executable, TOOL], input=json.dumps(request), text=True,
            env={"HOME": str(self.home)}, capture_output=True,
        )
        self.assertNotIn(OWNER, result.stderr)
        self.assertNotIn(PAYMENT, result.stderr + result.stdout)
        if fail:
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse(result.stdout)
            return
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(result.stderr)
        return json.loads(result.stdout)

    def test_expired_grants_start_today_and_keep_private_ledger(self):
        result = self.grant(membership={"supporters": {OWNER: 1}}, beta_expires_at=2)
        start = result["supporters"][OWNER] - 60 * DAY
        self.assertLessEqual(self.now, start)
        self.assertLessEqual(start, int(time.time()))
        self.assertEqual(self.ledger.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.ledger.parent.stat().st_mode & 0o777, 0o700)
        for value in (PAYMENT, OWNER):
            self.assertNotIn(value.encode(), self.ledger.read_bytes())

    def test_extends_later_expiry_preserving_other_grants_and_enrollment(self):
        beta = {"start": 1, "end": 2}
        trial = self.now + 60 * DAY
        policy = {"beta": beta, "supporters": {OTHER: 2, OWNER: self.now + DAY}}
        first = self.grant(membership=policy, beta_expires_at=trial)
        self.assertEqual(first, {"beta": beta, "supporters": {OTHER: 2, OWNER: trial + 60 * DAY}})
        second = self.grant(membership=first, beta_expires_at=trial, days=7, provider="other")
        self.assertEqual(second["supporters"][OWNER], trial + 67 * DAY)

    def test_retries_preserve_expiry_and_conflicts_fail_closed(self):
        first = self.grant()
        self.assertEqual(first, self.grant())
        self.assertEqual(first, self.grant(membership=first))
        self.grant(fail=True, owner=OTHER)
        self.grant(fail=True, days=90)
        self.grant(fail=True, payment_id="different")
        second = self.grant(membership=first, payment_id="different")
        self.assertEqual(second, self.grant(membership=second))
        self.grant(fail=True)

    def test_invalid_input_never_consumes_receipt(self):
        for item in [
            {"days": True}, {"days": 0}, {"payment_id": " "}, {"owner": "invalid"},
            {"provider": "PayPal"}, {"beta_expires_at": 253_402_300_799},
            {"membership": {"supporters": {OTHER: -1}}},
            {"membership": {"beta": {"start": 4, "end": 3}}},
            {"membership": {"unsupported": True}},
        ]:
            with self.subTest(item=item):
                self.grant(fail=True, **item)
        self.grant()

    def test_refuses_repository_or_public_ledger(self):
        (self.home / ".git").write_text("gitdir: fixture")
        self.grant(fail=True)
        self.assertFalse(self.ledger.exists())
        (self.home / ".git").unlink()
        self.grant()
        self.ledger.chmod(0o644)
        self.grant(fail=True)


if __name__ == "__main__":
    unittest.main()
