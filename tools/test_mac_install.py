"""Local builds must keep the installed app's designated code requirement."""
import importlib.util
import os
from pathlib import Path
from unittest import TestCase, mock, skipUnless


@skipUnless(os.name == "posix", "macOS build tooling uses fcntl")
class SigningTests(TestCase):
    def setUp(self):
        script = Path(__file__).resolve().parents[1] / "desktop/scripts/sign-local-macos.py"
        spec = importlib.util.spec_from_file_location("sign_local", script)
        self.signing = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.signing)
        self.signing.INSTALLED = mock.Mock()
        self.signing.INSTALLED.exists.return_value = True
        self.build = Path("candidate.app")

    def test_same_identity_checks_the_candidate_against_the_installed_requirement(self):
        self.signing.designated = mock.Mock(return_value="stable")
        self.signing.run = mock.Mock()
        self.assertEqual(self.signing.check_upgrade(self.build), "stable")
        self.signing.run.assert_called_once_with(
            self.signing.CODESIGN, "--verify", "--strict", "-R=stable", self.build
        )

    def test_changed_identity_never_reaches_install(self):
        self.signing.designated = mock.Mock(side_effect=["changed", "stable"])
        self.signing.run = mock.Mock()
        with self.assertRaisesRegex(SystemExit, "签名要求发生变化"):
            self.signing.install(self.build)
        self.signing.run.assert_not_called()

    def test_ad_hoc_signature_or_wrong_product_is_rejected(self):
        self.signing.check_bundle = mock.Mock()
        for requirement in ['cdhash H"deadbeef"', 'identifier "different" and certificate leaf = H"' + "0" * 40 + '"']:
            self.signing.run = mock.Mock(return_value=mock.Mock(stdout="", stderr="designated => " + requirement))
            with self.assertRaisesRegex(SystemExit, "固定签名身份"):
                self.signing.designated(self.build)
