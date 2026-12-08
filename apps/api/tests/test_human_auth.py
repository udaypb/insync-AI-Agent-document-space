import os
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "apps" / "api"))
sys.path.insert(0, str(ROOT / "packages" / "py_shared"))

from auth import AuthError, AuthService, default_display_name_from_email
from auth import Auth0Provider
from db import JsonDatabaseAdapter
from insync_shared.demo_documents import DemoDocument


class HumanAuthTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.old_env = dict(os.environ)
        os.environ["AUTH_PROVIDER"] = "dev"
        os.environ["INSYNC_ENABLE_DEV_AUTH"] = "true"
        os.environ["INSYNC_METADATA_STORE"] = "local"
        os.environ["INSYNC_METADATA_FILE"] = str(Path(self.tempdir.name) / "main-auth.json")
        os.environ["INSYNC_DEMO_USER_EMAIL"] = "demo@example.com"
        os.environ["INSYNC_DEMO_USER_NAME"] = "Demo Human"
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / "auth.json"))
        self.auth = AuthService(self.db)

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self.old_env)
        self.tempdir.cleanup()

    def test_dev_provider_maps_to_stable_internal_user(self):
        first = self.auth.authenticate_bearer("dev:auth0-subject")
        second = self.auth.authenticate_bearer("dev:auth0-subject")

        self.assertEqual(first.user_id, second.user_id)
        self.assertTrue(first.user_id.startswith("usr-"))
        self.assertEqual(first.email, "demo@example.com")
        self.assertEqual(first.display_name, "Demo Human")
        self.assertEqual(self.db.get_user(first.user_id)["primaryEmail"], "demo@example.com")

    def test_profile_update_persists_display_name_and_preferences(self):
        user = self.auth.authenticate_bearer("dev:user-profile")
        updated = self.auth.update_current_user_profile(user, "  Priya   Raman  ", {
            "defaultDocumentView": "markdown",
            "agentSuggestionMode": "comments_only",
            "emailDigest": "weekly",
        })

        self.assertEqual(updated.display_name, "Priya Raman")
        self.assertTrue(updated.onboarding_completed)
        self.assertEqual(updated.preferences["defaultDocumentView"], "markdown")

        os.environ["INSYNC_DEMO_USER_NAME"] = "Changed Provider Name"
        hydrated = self.auth.authenticate_bearer("dev:user-profile")
        self.assertEqual(hydrated.display_name, "Priya Raman")
        self.assertTrue(hydrated.onboarding_completed)
        self.assertEqual(hydrated.preferences["emailDigest"], "weekly")

    def test_profile_update_falls_back_to_email_for_blank_display_name(self):
        user = self.auth.authenticate_bearer("dev:user-blank-name")
        updated = self.auth.update_current_user_profile(user, "   ", {
            "defaultDocumentView": "rich_text",
            "agentSuggestionMode": "review_first",
            "emailDigest": "none",
        })

        self.assertEqual(updated.display_name, "demo@example.com")

    def test_dev_provider_is_explicitly_disabled_without_flag(self):
        os.environ["ENVIRONMENT"] = "production"
        os.environ["INSYNC_ENABLE_DEV_AUTH"] = "false"
        auth = AuthService(self.db)
        with self.assertRaises(AuthError):
            auth.authenticate_bearer("dev:auth0-subject")

    def test_blank_auth0_jwks_url_falls_back_to_issuer_url(self):
        os.environ["AUTH0_DOMAIN"] = "tenant.example.auth0.com"
        os.environ["AUTH0_AUDIENCE"] = "https://api.insyncdocs.com"
        os.environ["AUTH0_JWKS_URL"] = ""

        provider = Auth0Provider()

        self.assertEqual(provider.jwks.uri, "https://tenant.example.auth0.com/.well-known/jwks.json")

    def test_auth0_default_display_name_prefers_email_local_part(self):
        self.assertEqual(
            default_display_name_from_email("test.user@example.com"),
            "test.user",
        )
        self.assertEqual(default_display_name_from_email(""), "")

    def test_document_access_uses_internal_user_not_forged_header(self):
        user_a = self.auth.authenticate_bearer("dev:user-a")
        user_b = self.auth.authenticate_bearer("dev:user-b")
        self.db.data["workspaces"] = [
            {"workspaceId": "ws-a", "ownerId": user_a.user_id, "name": "A"},
        ]
        self.db.data["documents"] = [
            DemoDocument("ws-a", "doc-a", "A", "now", "now", "# A"),
        ]

        import main
        main.db = self.db

        _, role_a = main._get_doc_access(user_a.user_id, "doc-a", user_a.user_id)
        _, role_b = main._get_doc_access(user_b.user_id, "doc-a", user_b.user_id)

        self.assertEqual(role_a, "owner")
        self.assertIsNone(role_b)


if __name__ == "__main__":
    unittest.main()
