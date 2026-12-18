import contextlib
import http.client
import io
import json
import threading
import unittest
from http.cookies import SimpleCookie
from http.server import HTTPServer
from unittest.mock import Mock, patch

from server import (
    AI_RESULT_SCHEMA,
    AnalysisError,
    FinTrackHandler,
    REQUEST_TIMES,
    SESSION_REQUEST_TIMES,
    allow_request,
    build_provider_request,
    extract_output_text,
    is_allowed_client_address,
    is_public_deployment,
    rate_limit_client_key,
    validate_ai_result,
    validate_analysis_payload,
)


def valid_payload():
    return {
        "currency": "BRL",
        "currentMonth": {
            "month": "2026-12",
            "daysElapsed": 5,
            "daysInMonth": 31,
            "income": 4000,
            "expense": 1200,
            "expenseTransactions": 6,
            "expenseDays": 4,
            "categories": [{"category": "Alimentação", "amount": 800}],
        },
        "previousComparablePeriod": {
            "month": "2026-11",
            "daysCompared": 5,
            "hasExpenseData": True,
            "expense": 1000,
            "categories": [{"category": "Alimentação", "amount": 600}],
        },
        "monthlyHistory": [
            {
                "month": "2026-12",
                "income": 4000,
                "expense": 1200,
                "categories": [{"category": "Alimentação", "amount": 800}],
            }
        ],
        "calculatedMetrics": {
            "expenseChangeAmount": 200,
            "expenseChangePercent": 20,
            "incomeCommitmentPercent": 30,
            "estimatedMonthEndExpense": 7440,
            "forecastAvailable": True,
        },
        "dataIsLimited": False,
    }


class AnalysisPayloadTests(unittest.TestCase):
    def test_accepts_aggregated_financial_data(self):
        validate_analysis_payload(valid_payload())

    def test_rejects_personal_transaction_fields(self):
        payload = valid_payload()
        payload["transactions"] = [{"id": "secret", "description": "Personal purchase"}]
        with self.assertRaises(AnalysisError):
            validate_analysis_payload(payload)

    def test_rejects_invalid_categories_and_months(self):
        invalid_category = valid_payload()
        invalid_category["currentMonth"]["categories"][0]["category"] = "Unknown"
        invalid_month = valid_payload()
        invalid_month["currentMonth"]["month"] = "2026-13"
        for payload in (invalid_category, invalid_month):
            with self.subTest(payload=payload):
                with self.assertRaises(AnalysisError):
                    validate_analysis_payload(payload)

    def test_provider_request_uses_structured_json_and_no_storage(self):
        request = build_provider_request(valid_payload())
        self.assertFalse(request["store"])
        self.assertEqual(request["text"]["format"]["schema"], AI_RESULT_SCHEMA)
        self.assertEqual(request["text"]["format"]["type"], "json_schema")
        self.assertNotIn("transactions", request["input"][1]["content"])

    def test_extracts_and_validates_structured_output(self):
        expected = {"insights": ["Resumo"], "savingsIdeas": [], "alerts": []}
        response = {
            "output": [{
                "type": "message",
                "content": [{"type": "output_text", "text": json.dumps(expected)}],
            }]
        }
        self.assertEqual(json.loads(extract_output_text(response)), expected)
        self.assertEqual(validate_ai_result(expected), expected)

    def test_rejects_invalid_ai_output(self):
        for result in (
            {"insights": "not a list", "savingsIdeas": [], "alerts": []},
            {"insights": [""], "savingsIdeas": [], "alerts": []},
            {"insights": [], "savingsIdeas": [], "alerts": [], "extra": "value"},
        ):
            with self.subTest(result=result):
                with self.assertRaises(AnalysisError):
                    validate_ai_result(result)

    def test_rate_limit_blocks_requests_after_limit(self):
        REQUEST_TIMES.clear()
        for _ in range(10):
            self.assertTrue(allow_request("127.0.0.1", now=100))
        self.assertFalse(allow_request("127.0.0.1", now=100))
        self.assertTrue(allow_request("127.0.0.1", now=161))

    def test_public_deployment_uses_platform_forwarded_client_ip(self):
        with patch.dict(
            "os.environ",
            {"FINTRACK_PUBLIC_DEPLOYMENT": "1"},
            clear=True,
        ):
            self.assertTrue(is_public_deployment())
            self.assertTrue(is_allowed_client_address("10.0.0.1"))
            self.assertEqual(
                rate_limit_client_key("10.0.0.1", "203.0.113.12, 10.0.0.1"),
                "203.0.113.12",
            )
            self.assertEqual(
                rate_limit_client_key("10.0.0.1", "invalid"),
                "10.0.0.1",
            )

    def test_local_deployment_does_not_trust_forwarded_client_ip(self):
        with patch.dict("os.environ", {}, clear=True):
            self.assertFalse(is_public_deployment())
            self.assertFalse(is_allowed_client_address("10.0.0.1"))
            self.assertTrue(is_allowed_client_address("127.0.0.1"))
            self.assertEqual(
                rate_limit_client_key("127.0.0.1", "203.0.113.12"),
                "127.0.0.1",
            )


class AuthenticationEndpointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = HTTPServer(("127.0.0.1", 0), FinTrackHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=2)

    def setUp(self):
        SESSION_REQUEST_TIMES.clear()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        result = (response.status, response.read().decode("utf-8"), response.getheaders())
        connection.close()
        return result

    def csrf_cookie(self):
        status, _, headers = self.request("GET", "/auth.html")
        self.assertEqual(status, 200)
        set_cookie = next(value for name, value in headers if name.lower() == "set-cookie")
        cookie = SimpleCookie()
        cookie.load(set_cookie)
        csrf = cookie["fintrack_csrf"].value
        return csrf, f"fintrack_csrf={csrf}"

    def same_origin_headers(self, csrf, cookie):
        return {
            "Origin": f"http://127.0.0.1:{self.port}",
            "Cookie": cookie,
            "X-CSRF-Token": csrf,
            "Content-Type": "application/json",
        }

    def test_auth_csp_allows_required_google_popup_resources(self):
        status, _, headers = self.request("GET", "/auth.html")
        policy = next(value for name, value in headers if name.lower() == "content-security-policy")
        self.assertEqual(status, 200)
        self.assertIn("https://www.gstatic.com", policy)
        self.assertIn("https://accounts.google.com", policy)

    def test_static_routes_serve_only_frontend_assets(self):
        status, _, _ = self.request("GET", "/css/style.css")
        self.assertEqual(status, 200)

        for path in ("/server.py", "/services/import_service.py", "/README.md"):
            with self.subTest(path=path):
                status, _, _ = self.request("GET", path)
                self.assertEqual(status, 404)

    def test_session_exchange_requires_origin_and_csrf_protection(self):
        csrf, cookie = self.csrf_cookie()
        status, _, _ = self.request(
            "POST",
            "/api/session",
            body=json.dumps({"idToken": "token"}),
            headers={
                "Cookie": cookie,
                "X-CSRF-Token": csrf,
                "Content-Type": "application/json",
            },
        )
        self.assertEqual(status, 403)

    def test_unauthenticated_user_cannot_load_private_app_or_analysis_api(self):
        csrf, cookie = self.csrf_cookie()
        status, _, headers = self.request("GET", "/index.html")
        self.assertEqual(status, 303)
        self.assertEqual(dict(headers)["Location"], "/auth.html")

        status, body, _ = self.request(
            "POST",
            "/api/financial-analysis",
            body=json.dumps(valid_payload()),
            headers=self.same_origin_headers(csrf, cookie),
        )
        self.assertEqual(status, 401)
        self.assertIn("Entre novamente", json.loads(body)["error"])

        status, body, _ = self.request("GET", "/api/session")
        self.assertEqual(status, 200)
        self.assertFalse(json.loads(body)["authenticated"])

    def test_valid_firebase_token_creates_server_checked_session(self):
        csrf, csrf_cookie = self.csrf_cookie()
        fake_auth = Mock()
        fake_auth.verify_id_token.return_value = {"uid": "user-123", "email": "user@example.com"}
        fake_auth.create_session_cookie.return_value = "signed-session-cookie"
        fake_auth.verify_session_cookie.return_value = {
            "uid": "user-123",
            "email": "user@example.com",
        }

        with patch("server.get_firebase_admin_auth", return_value=(fake_auth, RuntimeError)):
            status, body, headers = self.request(
                "POST",
                "/api/session",
                body=json.dumps({"idToken": "valid-firebase-id-token"}),
                headers=self.same_origin_headers(csrf, csrf_cookie),
            )
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["uid"], "user-123")
            session_header = next(
                value for name, value in headers
                if name.lower() == "set-cookie" and value.startswith("fintrack_session=")
            )
            self.assertIn("HttpOnly", session_header)
            self.assertIn("SameSite=Lax", session_header)

            status, _, _ = self.request(
                "GET",
                "/",
                headers={"Cookie": f"{csrf_cookie}; fintrack_session=signed-session-cookie"},
            )
            self.assertEqual(status, 200)
            fake_auth.verify_session_cookie.assert_called_with(
                "signed-session-cookie",
                check_revoked=True,
            )
            status, body, logout_headers = self.request(
                "POST",
                "/api/session/logout",
                body="{}",
                headers=self.same_origin_headers(
                    csrf,
                    f"{csrf_cookie}; fintrack_session=signed-session-cookie",
                ),
            )
            self.assertEqual(status, 200)
            self.assertFalse(json.loads(body)["authenticated"])
            cleared_cookie = next(
                value for name, value in logout_headers
                if name.lower() == "set-cookie" and value.startswith("fintrack_session=")
            )
            self.assertIn("Max-Age=0", cleared_cookie)

    def test_rejected_token_explains_firebase_project_mismatch(self):
        csrf, cookie = self.csrf_cookie()
        fake_auth = Mock()
        fake_auth.verify_id_token.side_effect = ValueError(
            "Failed to ascertain project ID from the credential or the environment."
        )
        server_log = io.StringIO()
        with patch("server.get_firebase_admin_auth", return_value=(fake_auth, RuntimeError)):
            with contextlib.redirect_stderr(server_log):
                status, body, _ = self.request(
                    "POST",
                    "/api/session",
                    body=json.dumps({"idToken": "token-from-another-project"}),
                    headers=self.same_origin_headers(csrf, cookie),
                )
        self.assertEqual(status, 503)
        self.assertIn("GOOGLE_CLOUD_PROJECT", json.loads(body)["error"])
        self.assertIn("Firebase ID token verification failed (ValueError)", server_log.getvalue())
        self.assertIn("ValueError", server_log.getvalue())
        self.assertNotIn("token-from-another-project", server_log.getvalue())


if __name__ == "__main__":
    unittest.main()
