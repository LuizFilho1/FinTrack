import base64
import http.client
import json
import threading
import time
import uuid
import unittest
from unittest.mock import patch
from http.server import HTTPServer

from services.import_service import (
    _transaction_ids,
    _validate_reviewed_rows,
    check_import_duplicates,
    commit_import,
    undo_import,
)
from services.statement_importer import ImportFileError, parse_csv, parse_ofx, parse_statement
from server import FinTrackHandler, STAGED_IMPORTS, STAGED_IMPORTS_LOCK


VALID_OFX = b"""OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX>
<BANKMSGSRSV1><STMTTRNRS><STMTRS>
<BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261201<TRNAMT>-45.90<FITID>fit-001<NAME>Supermercado</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261202<TRNAMT>1200.00<FITID>fit-002<NAME>Salario</STMTTRN>
</BANKTRANLIST><LEDGERBAL><BALAMT>5000.00<DTASOF>20261202</LEDGERBAL>
</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>"""


class StatementParserTests(unittest.TestCase):
    def test_parses_valid_ofx_and_fitz_ids(self):
        transactions = parse_ofx(VALID_OFX)
        self.assertEqual(len(transactions), 2)
        self.assertEqual(transactions[0]["date"], "2026-12-01")
        self.assertEqual(transactions[0]["type"], "expense")
        self.assertEqual(transactions[0]["amount"], 45.9)
        self.assertEqual(transactions[0]["externalId"], "fit-001")
        self.assertEqual(transactions[1]["type"], "income")

    def test_rejects_invalid_ofx_and_deduplicates_fitid(self):
        with self.assertRaises(ImportFileError):
            parse_ofx(b"<OFX><BANKTRANLIST></BANKTRANLIST></OFX>")
        duplicate = VALID_OFX.replace(
            b"<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261202<TRNAMT>1200.00<FITID>fit-002<NAME>Salario</STMTTRN>",
            b"<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261202<TRNAMT>1200.00<FITID>fit-001<NAME>Salario</STMTTRN>",
        )
        self.assertEqual(len(parse_ofx(duplicate)), 1)

    def test_parses_csv_with_semicolons_and_brazilian_money(self):
        data = "Data;Descrição;Valor;Tipo\n15/12/2026;Farmácia;R$ 1.234,56;Despesa\n".encode()
        result = parse_csv(data)
        self.assertFalse(result["needsMapping"])
        transaction = result["transactions"][0]
        self.assertEqual(transaction["amount"], 1234.56)
        self.assertEqual(transaction["type"], "expense")
        self.assertEqual(transaction["date"], "2026-12-15")

    def test_parses_csv_with_commas_and_us_number_format(self):
        data = "date,description,amount\n2026-12-01,Store,\"1,234.56\"\n".encode()
        result = parse_csv(data)
        self.assertEqual(result["transactions"][0]["amount"], 1234.56)
        self.assertEqual(result["transactions"][0]["type"], "income")

    def test_requests_manual_mapping_when_headers_are_unknown(self):
        result = parse_csv(b"posted,merchant,total\n2026-12-01,Store,25.00\n")
        self.assertTrue(result["needsMapping"])
        self.assertEqual(result["rowCount"], 1)
        mapped = parse_csv(
            b"posted,merchant,total\n2026-12-01,Store,25.00\n",
            {"date": 0, "description": 1, "amount": 2},
        )
        self.assertEqual(mapped["transactions"][0]["description"], "Store")

    def test_rejects_empty_file_invalid_date_and_invalid_amount(self):
        for contents in (
            b"",
            b"date,description,amount\n2026-02-30,Market,12.00\n",
            b"date,description,amount\n2026-12-01,Market,invalid\n",
            b"date,description,amount\n2026-12-01,Market,12.34.56\n",
            b'date,description,amount\n2026-12-01,Market,"1,234.567"\n',
        ):
            with self.subTest(contents=contents), self.assertRaises(ImportFileError):
                parse_statement("statement.csv", contents)

    def test_rejects_invalid_or_ambiguous_column_mappings(self):
        contents = b"date,description,amount,type\n2026-12-01,Store,25.00,expense\n"
        for mapping in (
            "not a mapping",
            {"date": True, "description": 1, "amount": 2},
            {"date": 0, "description": 1, "amount": 2, "type": 2},
            {"date": 0, "description": 1, "amount": 2, "unexpected": 3},
        ):
            with self.subTest(mapping=mapping), self.assertRaises(ImportFileError):
                parse_csv(contents, mapping)

    def test_rejects_oversized_and_unsupported_files(self):
        with self.assertRaises(ImportFileError):
            parse_statement("statement.csv", b"x" * (5 * 1024 * 1024 + 1))
        with self.assertRaises(ImportFileError):
            parse_statement("statement.txt", b"data")

    def test_identical_legitimate_rows_have_distinct_ids(self):
        contents = (
            b"date,description,amount\n"
            b"2026-12-01,Coffee,12.50\n"
            b"2026-12-01,Coffee,12.50\n"
        )
        rows = parse_csv(contents)["transactions"]
        row_ids = _transaction_ids("uid-1", "account-1", [
            {
                **row,
                "category": "Alimentação",
            }
            for row in rows
        ])
        self.assertEqual(len(set(row_ids)), 2)

    def test_ofx_parser_returns_balance_when_present(self):
        result = parse_statement("statement.ofx", VALID_OFX)
        self.assertEqual(result["balance"], 5000.0)
        self.assertEqual(result["balanceDate"], "2026-12-02")


class FakeSnapshot:
    def __init__(self, reference):
        self.reference = reference
        self.id = reference.id
        self._data = reference.database.documents.get(reference.path)
        self.exists = self._data is not None

    def to_dict(self):
        return dict(self._data) if self._data is not None else None


class FakeDocumentReference:
    def __init__(self, database, path):
        self.database = database
        self.path = path
        self.id = path[-1]

    def collection(self, name):
        return FakeCollection(self.database, (*self.path, name))

    def get(self):
        return FakeSnapshot(self)

    def create(self, data):
        if self.get().exists:
            raise RuntimeError("Document already exists")
        self.database.documents[self.path] = dict(data)


class FakeCollection:
    def __init__(self, database, path):
        self.database = database
        self.path = path

    def document(self, identifier=None):
        return FakeDocumentReference(
            self.database,
            (*self.path, identifier or uuid.uuid4().hex),
        )

    def stream(self):
        return (
            FakeSnapshot(FakeDocumentReference(self.database, path))
            for path in self.database.documents
            if path[:-1] == self.path
        )


class FakeTransaction:
    def __init__(self, database):
        self.database = database

    def get(self, reference):
        yield reference.get()

    def get_all(self, references):
        return (reference.get() for reference in reversed(references))

    def create(self, reference, data):
        reference.create(data)

    def update(self, reference, updates):
        self.database.documents[reference.path].update(updates)

    def delete(self, reference):
        self.database.documents.pop(reference.path, None)


class FakeDatabase:
    def __init__(self):
        self.documents = {}

    def collection(self, name):
        return FakeCollection(self, (name,))

    def get_all(self, references):
        return (reference.get() for reference in reversed(references))

    def transaction(self, max_attempts):
        return FakeTransaction(self)


class ImportServiceTests(unittest.TestCase):
    def test_import_description_limit_matches_statement_parser(self):
        source = {
            "date": "2026-12-01",
            "description": "x" * 160,
            "amount": 12.5,
            "type": "expense",
            "category": "Outros",
        }

        reviewed = _validate_reviewed_rows([source], [source])
        self.assertEqual(len(reviewed[0]["description"]), 160)

        too_long = {**source, "description": "x" * 161}
        with self.assertRaises(ValueError):
            _validate_reviewed_rows([too_long], [source])

    def test_missing_category_defaults_to_other_category(self):
        source = {
            "date": "2026-12-01",
            "description": "Coffee",
            "amount": 12.5,
            "type": "expense",
            "externalId": "external",
            "fingerprint": "fingerprint",
        }

        reviewed = _validate_reviewed_rows(
            [{**source, "category": ""}],
            [source],
        )

        self.assertEqual(reviewed[0]["category"], "Outros")

    def test_rejects_non_finite_and_oversized_reviewed_amounts(self):
        source = {
            "date": "2026-12-01",
            "description": "Coffee",
            "amount": 12.5,
            "type": "expense",
            "category": "Alimentação",
            "externalId": "external",
            "fingerprint": "fingerprint",
        }
        for amount in (float("nan"), float("inf"), 10 ** 400):
            reviewed = {**source, "amount": amount}
            with self.subTest(amount_type=type(amount).__name__), self.assertRaises(ValueError):
                _validate_reviewed_rows([reviewed], [source])

    def test_duplicate_check_matches_snapshots_by_document_reference(self):
        database = FakeDatabase()
        database.documents[("users", "user-a", "accounts", "account-a")] = {
            "name": "Conta de teste",
        }
        rows = parse_csv(
            b"date,description,amount\n"
            b"2026-12-01,Coffee,-12.50\n"
            b"2026-12-02,Market,-34.00\n"
        )["transactions"]
        rows = [{**row, "category": "Alimentação"} for row in rows]
        first_id = _transaction_ids("user-a", "account-a", [rows[0]])[0]
        database.documents[
            ("users", "user-a", "transactions", first_id)
        ] = {"description": "Already imported"}

        duplicates = check_import_duplicates(
            database,
            "user-a",
            "account-a",
            {"transactions": rows},
            rows,
        )

        self.assertEqual(duplicates, [True, False])

    def test_commit_is_idempotent_and_undo_only_deletes_its_transactions(self):
        database = FakeDatabase()
        database.documents[("users", "user-a", "accounts", "account-a")] = {
            "name": "Conta de teste",
        }
        rows = parse_csv(
            b"date,description,amount\n"
            b"2026-12-01,Coffee,-12.50\n"
            b"2026-12-01,Coffee,-12.50\n"
        )["transactions"]
        rows = [{**row, "category": ""} for row in rows]
        payload = {
            "accountId": "account-a",
            "preview": {
                "format": "CSV",
                "fileName": "synthetic.csv",
                "accountName": "Conta de teste",
                "transactions": rows,
            },
            "rows": rows,
        }
        with patch("services.import_service.transactional", lambda function: function):
            first = commit_import(database, "user-a", payload)
            second = commit_import(database, "user-a", payload)

            self.assertEqual(first["importedCount"], 2)
            self.assertEqual(first["duplicateCount"], 0)
            imported_rows = [
                data for path, data in database.documents.items()
                if len(path) == 4 and path[2] == "transactions"
            ]
            self.assertEqual(
                [row["category"] for row in imported_rows],
                ["Outros", "Outros"],
            )
            self.assertEqual(second["importedCount"], 0)
            self.assertEqual(second["duplicateCount"], 2)
            self.assertEqual(
                undo_import(database, "user-a", first["id"]),
                2,
            )
            self.assertEqual(
                undo_import(database, "user-a", second["id"]),
                0,
            )

        transaction_documents = [
            data for path, data in database.documents.items()
            if len(path) == 4 and path[2] == "transactions"
        ]
        self.assertEqual(transaction_documents, [])


class ImportRouteTests(unittest.TestCase):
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

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        result = (response.status, response.read().decode("utf-8"), response.getheaders())
        connection.close()
        return result

    def get_csrf(self):
        status, _, headers = self.request("GET", "/auth.html")
        self.assertEqual(status, 200)
        cookie = next(value.split(";", 1)[0] for name, value in headers if name.lower() == "set-cookie")
        return cookie.split("=", 1)[1], cookie

    def post_headers(self, csrf, cookie):
        return {
            "Origin": f"http://127.0.0.1:{self.port}",
            "Cookie": cookie,
            "X-CSRF-Token": csrf,
            "Content-Type": "application/json",
        }

    def test_import_routes_require_authenticated_session(self):
        status, body, _ = self.request("GET", "/api/import/accounts")
        self.assertEqual(status, 401)
        self.assertIn("Entre novamente", json.loads(body)["error"])

        csrf, cookie = self.get_csrf()
        status, body, _ = self.request(
            "POST",
            "/api/import/preview",
            body=json.dumps({"fileName": "x.csv", "content": ""}),
            headers=self.post_headers(csrf, cookie),
        )
        self.assertEqual(status, 401)
        self.assertIn("Entre novamente", json.loads(body)["error"])

    def test_preview_stages_file_only_for_its_session(self):
        csrf, cookie = self.get_csrf()
        payload = {
            "fileName": "extrato.csv",
            "content": base64.b64encode(
                b"Data,Descricao,Valor\n15/12/2026,Supermercado,-25.90\n"
            ).decode(),
        }
        with patch.object(FinTrackHandler, "_verified_session", return_value={"uid": "user-a"}):
            status, body, _ = self.request(
                "POST",
                "/api/import/preview",
                body=json.dumps(payload),
                headers=self.post_headers(csrf, cookie),
            )
        self.assertEqual(status, 200)
        response = json.loads(body)
        self.assertEqual(response["transactionCount"], 1)
        self.assertNotIn("content", response)
        with STAGED_IMPORTS_LOCK:
            staged = STAGED_IMPORTS[response["previewToken"]]
            self.assertEqual(staged["userId"], "user-a")
            self.assertNotIn("rawContent", staged)
            STAGED_IMPORTS.pop(response["previewToken"])

    def test_import_write_failure_returns_sanitized_error(self):
        csrf, cookie = self.get_csrf()
        with (
            patch.object(FinTrackHandler, "_verified_session", return_value={"uid": "user-a"}),
            patch.object(FinTrackHandler, "_import_database", side_effect=RuntimeError("private database detail")),
        ):
            status, body, _ = self.request(
                "POST",
                "/api/import/accounts",
                body=json.dumps({
                    "name": "Conta",
                    "institution": "Banco",
                    "type": "checking",
                }),
                headers=self.post_headers(csrf, cookie),
            )
        self.assertEqual(status, 500)
        self.assertNotIn("private database detail", body)
        self.assertIn("Não foi possível", json.loads(body)["error"])

    def test_preview_token_cannot_be_used_by_another_user(self):
        token = "A" * 43
        with STAGED_IMPORTS_LOCK:
            STAGED_IMPORTS[token] = {
                "userId": "user-a",
                "createdAt": time.monotonic(),
                "transactions": [],
            }
        try:
            with self.assertRaisesRegex(ValueError, "outra sessão"):
                FinTrackHandler._get_staged_import(object(), "user-b", token)
            with STAGED_IMPORTS_LOCK:
                self.assertIn(token, STAGED_IMPORTS)
        finally:
            with STAGED_IMPORTS_LOCK:
                STAGED_IMPORTS.pop(token, None)

    def test_import_requires_account_selection(self):
        with self.assertRaisesRegex(ValueError, "Selecione uma conta"):
            commit_import(object(), "user-a", {
                "accountId": "",
                "preview": {},
                "rows": [],
            })


if __name__ == "__main__":
    unittest.main()
