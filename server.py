import base64
import binascii
import ipaddress
import json
import math
import mimetypes
import os
import re
import secrets
import time
import threading
from collections import defaultdict, deque
from datetime import timedelta
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import Request, urlopen

from services.import_service import (
    check_import_duplicates,
    commit_import,
    create_account,
    create_category,
    list_accounts,
    list_categories,
    list_imports,
    undo_import,
)
from services.statement_importer import (
    MAX_FILE_BYTES,
    ImportFileError,
    parse_statement,
)
from services.transaction_categorizer import suggest_category


ROOT = Path(__file__).resolve().parent
OPENAI_URL = "https://api.openai.com/v1/responses"
DEFAULT_MODEL = "gpt-4.1-mini"
MAX_REQUEST_BYTES = 32_000
MAX_AUTH_REQUEST_BYTES = 16_000
MAX_IMPORT_REQUEST_BYTES = 7_200_000
MAX_STAGED_IMPORTS = 50
STAGED_IMPORT_TTL_SECONDS = 20 * 60
SESSION_COOKIE_NAME = "fintrack_session"
CSRF_COOKIE_NAME = "fintrack_csrf"
SESSION_DURATION_SECONDS = 5 * 24 * 60 * 60
RATE_LIMIT_REQUESTS = 10
RATE_LIMIT_WINDOW_SECONDS = 60
ALLOWED_CATEGORIES = {
    "Alimentação",
    "Transporte",
    "Educação",
    "Saúde",
    "Lazer",
    "Moradia",
    "Compras",
    "Salário",
    "Freelance",
    "Vendas",
    "Outros",
}
REQUEST_TIMES = defaultdict(deque)
SESSION_REQUEST_TIMES = defaultdict(deque)
RATE_LIMIT_LOCK = threading.Lock()
STAGED_IMPORTS = {}
STAGED_IMPORTS_LOCK = threading.Lock()

SYSTEM_PROMPT = (
    "Você é um analista de finanças pessoais cuidadoso. Escreva em português brasileiro, "
    "com linguagem clara, acolhedora e não julgadora. Analise exclusivamente os totais "
    "agregados enviados; eles não incluem descrições nem identificadores de transações. "
    "Não invente fatos, não faça cálculos novos, não trate estimativas como certezas e "
    "não recomende investimentos, crédito ou produtos financeiros. Sugira apenas revisões "
    "de hábitos/categorias quando sustentadas pelos dados. Se houver poucos dados, diga "
    "isso explicitamente. Retorne somente o objeto JSON no formato solicitado."
)

AI_RESULT_SCHEMA = {
    "type": "object",
    "properties": {
        "insights": {"type": "array", "items": {"type": "string"}},
        "savingsIdeas": {"type": "array", "items": {"type": "string"}},
        "alerts": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["insights", "savingsIdeas", "alerts"],
    "additionalProperties": False,
}


class FirebaseUnavailable(RuntimeError):
    pass


class AnalysisError(ValueError):
    pass


def get_firebase_admin_auth():
    try:
        import firebase_admin
        from firebase_admin import auth, exceptions
        from google.auth.exceptions import DefaultCredentialsError
    except ImportError as error:
        raise FirebaseUnavailable(
            "A autenticação do servidor requer firebase-admin. Instale requirements.txt."
        ) from error

    try:
        firebase_admin.get_app()
    except ValueError:
        try:
            firebase_admin.initialize_app()
        except (ValueError, exceptions.FirebaseError, DefaultCredentialsError, OSError) as error:
            raise FirebaseUnavailable(
                "Firebase Admin não está configurado. Defina GOOGLE_APPLICATION_CREDENTIALS."
            ) from error
    return auth, exceptions.FirebaseError


def _trim_expired_requests(requests, now, window):
    while requests and now - requests[0] >= window:
        requests.popleft()


def allow_request(client_address, now=None):
    now = time.monotonic() if now is None else now
    with RATE_LIMIT_LOCK:
        requests = REQUEST_TIMES[client_address]
        _trim_expired_requests(requests, now, RATE_LIMIT_WINDOW_SECONDS)
        if len(requests) >= RATE_LIMIT_REQUESTS:
            return False
        requests.append(now)
        return True


def allow_session_request(client_address, now=None):
    now = time.monotonic() if now is None else now
    with RATE_LIMIT_LOCK:
        requests = SESSION_REQUEST_TIMES[client_address]
        _trim_expired_requests(requests, now, RATE_LIMIT_WINDOW_SECONDS)
        if len(requests) >= 30:
            return False
        requests.append(now)
        return True


def is_public_deployment():
    return os.environ.get("FINTRACK_PUBLIC_DEPLOYMENT") == "1" or bool(
        os.environ.get("K_SERVICE")
    )


def is_allowed_client_address(remote_address):
    return is_public_deployment() or remote_address in {"127.0.0.1", "::1"}


def rate_limit_client_key(remote_address, forwarded_for=""):
    if not is_public_deployment():
        return remote_address
    candidate = forwarded_for.split(",", 1)[0].strip()
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return remote_address


def _is_number(value, minimum=0):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= minimum


def _validate_month(value):
    if not isinstance(value, str) or not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", value):
        raise AnalysisError("O mês informado é inválido.")


def _validate_categories(categories):
    if not isinstance(categories, list) or len(categories) > len(ALLOWED_CATEGORIES):
        raise AnalysisError("As categorias da análise são inválidas.")
    for item in categories:
        if (
            not isinstance(item, dict)
            or set(item) != {"category", "amount"}
            or item["category"] not in ALLOWED_CATEGORIES
            or not _is_number(item["amount"])
        ):
            raise AnalysisError("Uma categoria da análise contém dados inválidos.")


def validate_analysis_payload(payload):
    expected_keys = {
        "currency",
        "currentMonth",
        "previousComparablePeriod",
        "monthlyHistory",
        "calculatedMetrics",
        "dataIsLimited",
    }
    if not isinstance(payload, dict) or set(payload) != expected_keys:
        raise AnalysisError("O formato dos dados da análise é inválido.")
    if payload["currency"] != "BRL" or not isinstance(payload["dataIsLimited"], bool):
        raise AnalysisError("A moeda ou o indicador de dados limitados é inválido.")

    current = payload["currentMonth"]
    current_keys = {
        "month", "daysElapsed", "daysInMonth", "income", "expense",
        "expenseTransactions", "expenseDays", "categories",
    }
    if not isinstance(current, dict) or set(current) != current_keys:
        raise AnalysisError("Os dados do mês atual são inválidos.")
    _validate_month(current["month"])
    if (
        not isinstance(current["daysElapsed"], int)
        or isinstance(current["daysElapsed"], bool)
        or not 1 <= current["daysElapsed"] <= 31
        or not isinstance(current["daysInMonth"], int)
        or isinstance(current["daysInMonth"], bool)
        or not current["daysElapsed"] <= current["daysInMonth"] <= 31
        or not isinstance(current["expenseTransactions"], int)
        or isinstance(current["expenseTransactions"], bool)
        or current["expenseTransactions"] < 0
        or not isinstance(current["expenseDays"], int)
        or isinstance(current["expenseDays"], bool)
        or not 0 <= current["expenseDays"] <= current["daysElapsed"]
        or not _is_number(current["income"])
        or not _is_number(current["expense"])
    ):
        raise AnalysisError("Os totais ou períodos do mês atual são inválidos.")
    _validate_categories(current["categories"])

    previous = payload["previousComparablePeriod"]
    previous_keys = {"month", "daysCompared", "hasExpenseData", "expense", "categories"}
    if not isinstance(previous, dict) or set(previous) != previous_keys:
        raise AnalysisError("Os dados do período anterior são inválidos.")
    _validate_month(previous["month"])
    if (
        not isinstance(previous["daysCompared"], int)
        or isinstance(previous["daysCompared"], bool)
        or not 1 <= previous["daysCompared"] <= 31
        or not isinstance(previous["hasExpenseData"], bool)
        or not _is_number(previous["expense"])
    ):
        raise AnalysisError("Os totais ou períodos anteriores são inválidos.")
    _validate_categories(previous["categories"])

    history = payload["monthlyHistory"]
    if not isinstance(history, list) or not 1 <= len(history) <= 6:
        raise AnalysisError("O histórico mensal da análise é inválido.")
    seen_months = set()
    for period in history:
        if (
            not isinstance(period, dict)
            or set(period) != {"month", "income", "expense", "categories"}
        ):
            raise AnalysisError("Um período do histórico contém dados inválidos.")
        _validate_month(period["month"])
        if period["month"] in seen_months:
            raise AnalysisError("O histórico contém meses duplicados.")
        seen_months.add(period["month"])
        if not _is_number(period["income"]) or not _is_number(period["expense"]):
            raise AnalysisError("Um total do histórico contém dados inválidos.")
        _validate_categories(period["categories"])

    metrics = payload["calculatedMetrics"]
    metric_keys = {
        "expenseChangeAmount",
        "expenseChangePercent",
        "incomeCommitmentPercent",
        "estimatedMonthEndExpense",
        "forecastAvailable",
    }
    if not isinstance(metrics, dict) or set(metrics) != metric_keys:
        raise AnalysisError("As métricas calculadas são inválidas.")
    if (
        not _is_number(metrics["expenseChangeAmount"])
        and not (
            isinstance(metrics["expenseChangeAmount"], (int, float))
            and not isinstance(metrics["expenseChangeAmount"], bool)
            and math.isfinite(metrics["expenseChangeAmount"])
        )
    ):
        raise AnalysisError("A variação de despesas é inválida.")
    for name in ("expenseChangePercent", "incomeCommitmentPercent", "estimatedMonthEndExpense"):
        value = metrics[name]
        if value is not None and not (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and math.isfinite(value)
            and (name == "expenseChangePercent" or value >= 0)
        ):
            raise AnalysisError("Uma métrica calculada contém dados inválidos.")
    if not isinstance(metrics["forecastAvailable"], bool):
        raise AnalysisError("O indicador de previsão é inválido.")


def build_provider_request(payload):
    validate_analysis_payload(payload)
    return {
        "model": os.environ.get("OPENAI_MODEL", DEFAULT_MODEL),
        "store": False,
        "input": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": json.dumps(payload, ensure_ascii=False, separators=(",", ":")),
            },
        ],
        "text": {
            "format": {
                "type": "json_schema",
                "name": "fintrack_insights",
                "strict": True,
                "schema": AI_RESULT_SCHEMA,
            }
        },
    }


def extract_output_text(response):
    if not isinstance(response, dict) or not isinstance(response.get("output"), list):
        raise AnalysisError("A resposta do provedor está em formato inválido.")
    for item in response["output"]:
        if not isinstance(item, dict) or item.get("type") != "message":
            continue
        for content in item.get("content", []):
            if isinstance(content, dict) and content.get("type") == "output_text":
                text = content.get("text")
                if isinstance(text, str):
                    return text
    raise AnalysisError("A resposta do provedor não contém uma análise.")


def validate_ai_result(result):
    if not isinstance(result, dict) or set(result) != {"insights", "savingsIdeas", "alerts"}:
        raise AnalysisError("O resultado da análise está em formato inválido.")
    for items in result.values():
        if (
            not isinstance(items, list)
            or len(items) > 8
            or any(not isinstance(item, str) or not item.strip() or len(item) > 500 for item in items)
        ):
            raise AnalysisError("O resultado da análise contém itens inválidos.")
    return result


class FinTrackHandler(BaseHTTPRequestHandler):
    server_version = "FinTrack/1.0"
    sys_version = ""

    def end_headers(self):
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; "
            "script-src 'self' https://www.gstatic.com https://cdn.jsdelivr.net; "
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com; "
            "img-src 'self' data: https://*.googleusercontent.com; "
            "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com "
            "wss://*.firebaseio.com https://*.firebaseapp.com https://api.openai.com; "
            "frame-src 'self' https://*.firebaseapp.com https://accounts.google.com "
            "https://*.google.com; object-src 'none'; base-uri 'self'; "
            "form-action 'self'; frame-ancestors 'none'",
        )
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("X-Frame-Options", "DENY")
        super().end_headers()

    def do_GET(self):
        request_path = unquote(urlsplit(self.path).path)
        if request_path == "/api/session":
            self._send_session_status()
            return
        if request_path in {
            "/api/import/accounts",
            "/api/import/categories",
            "/api/import/history",
        }:
            self._handle_import_get(request_path)
            return
        if request_path in {"/", "/index.html"}:
            try:
                session = self._verified_session()
            except FirebaseUnavailable as error:
                self._send_json(503, {"error": str(error)})
                return
            if not session:
                self.send_response(303)
                self.send_header("Location", "/auth.html")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return
            self._send_file(ROOT / "index.html", set_csrf=True)
            return
        if request_path == "/auth.html":
            self._send_file(ROOT / "auth.html", set_csrf=True)
            return
        relative_path = Path(request_path.lstrip("/"))
        asset_directory = relative_path.parts[0] if relative_path.parts else ""
        expected_suffix = {"css": ".css", "js": ".js"}.get(asset_directory)
        if (
            len(relative_path.parts) < 2
            or not expected_suffix
            or relative_path.suffix != expected_suffix
        ):
            self.send_error(404, "Not Found")
            return
        candidate = (ROOT / relative_path).resolve()
        if (
            not candidate.is_relative_to(ROOT / asset_directory)
            or not candidate.is_file()
        ):
            self.send_error(404, "Not Found")
            return
        self._send_file(candidate)

    def do_POST(self):
        request_path = urlsplit(self.path).path
        if request_path in {"/api/session", "/api/session/logout"}:
            self._handle_session_request(request_path)
            return
        if request_path == "/api/financial-analysis":
            self._handle_analysis_request()
            return
        if request_path.startswith("/api/import/"):
            self._handle_import_post(request_path)
            return
        self.send_error(404, "Not Found")

    def _send_file(self, path, set_csrf=False):
        try:
            content = path.read_bytes()
        except OSError:
            self.send_error(404, "Not Found")
            return
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in {
            "application/javascript",
            "application/json",
        }:
            content_type += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store" if path.name in {"index.html", "auth.html"} else "no-cache")
        self.send_header("Content-Length", str(len(content)))
        if set_csrf:
            self.send_header("Set-Cookie", self._csrf_cookie_header(secrets.token_urlsafe(32)))
        self.end_headers()
        self.wfile.write(content)

    def _validate_same_origin_request(self):
        origin = self.headers.get("Origin", "")
        host = self.headers.get("Host", "")
        forwarded_proto = self.headers.get("X-Forwarded-Proto", "http")
        is_secure = forwarded_proto == "https" or os.environ.get("FINTRACK_COOKIE_SECURE") == "1"
        expected_origin = f"{'https' if is_secure else 'http'}://{host}"
        if not host or origin != expected_origin:
            return False
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", ""))
            csrf_cookie = cookie[CSRF_COOKIE_NAME].value
        except (KeyError, ValueError):
            return False
        csrf_header = self.headers.get("X-CSRF-Token", "")
        return bool(csrf_header) and secrets.compare_digest(csrf_cookie, csrf_header)

    def _request_json(self, max_bytes=MAX_AUTH_REQUEST_BYTES):
        try:
            content_length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "Tamanho da solicitação inválido."})
            return None
        if content_length <= 0 or content_length > max_bytes:
            self._send_json(413, {"error": "Tamanho da solicitação inválido."})
            return None
        try:
            payload = json.loads(self.rfile.read(content_length).decode("utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError):
            self._send_json(400, {"error": "A solicitação contém JSON inválido."})
            return None
        if not isinstance(payload, dict):
            self._send_json(400, {"error": "Formato de solicitação inválido."})
            return None
        return payload

    def _handle_session_request(self, request_path):
        if not self._validate_same_origin_request():
            self._send_json(403, {"error": "Solicitação não permitida. Atualize a página e tente novamente."})
            return
        if not is_allowed_client_address(self.client_address[0]):
            self._send_json(403, {"error": "Este backend está disponível somente neste dispositivo."})
            return
        rate_limit_key = rate_limit_client_key(
            self.client_address[0],
            self.headers.get("X-Forwarded-For", ""),
        )
        if not allow_session_request(rate_limit_key):
            self._send_json(429, {"error": "Muitas tentativas de autenticação. Aguarde um minuto."})
            return

        if request_path == "/api/session/logout":
            self._send_json(
                200,
                {"authenticated": False},
                extra_headers=[
                    self._session_cookie_header("", max_age=0),
                    self._csrf_cookie_header("", max_age=0),
                ],
            )
            return

        payload = self._request_json()
        if payload is None:
            return
        id_token = payload.get("idToken")
        if not isinstance(id_token, str) or not id_token or len(id_token) > 8_000:
            self._send_json(400, {"error": "Credencial de autenticação inválida."})
            return

        failure_stage = "Firebase ID token verification"
        try:
            auth, firebase_error = get_firebase_admin_auth()
            auth.verify_id_token(id_token, check_revoked=True)
            failure_stage = "Firebase session cookie creation"
            session_cookie = auth.create_session_cookie(
                id_token,
                expires_in=timedelta(seconds=SESSION_DURATION_SECONDS),
            )
            failure_stage = "Firebase session cookie verification"
            decoded = auth.verify_session_cookie(session_cookie, check_revoked=True)
        except FirebaseUnavailable as error:
            self._send_json(503, {"error": str(error)})
            return
        except (ValueError, firebase_error) as error:
            self.log_message(
                "%s failed (%s)",
                failure_stage,
                type(error).__name__,
            )
            if (
                isinstance(error, ValueError)
                and "Failed to ascertain project ID" in str(error)
            ):
                self._send_json(
                    503,
                    {
                        "error": (
                            "O Firebase Admin não conseguiu identificar o ID do projeto. "
                            "Configure GOOGLE_CLOUD_PROJECT com o projectId de "
                            "js/firebase-config.js e GOOGLE_APPLICATION_CREDENTIALS com "
                            "a credencial Admin desse projeto; depois reinicie o servidor."
                        )
                    },
                )
                return
            self._send_json(
                401,
                {
                    "error": (
                        "O Firebase Admin rejeitou o token de login. Confirme se a credencial "
                        "Firebase Admin pertence ao mesmo projeto configurado em "
                        "js/firebase-config.js e reinicie o servidor."
                    )
                },
            )
            return

        self._send_json(
            200,
            {"authenticated": True, "uid": decoded["uid"], "email": decoded.get("email", "")},
            extra_headers=[self._session_cookie_header(session_cookie)],
        )

    def _handle_analysis_request(self):
        if not self._validate_same_origin_request():
            self._send_json(403, {"error": "Solicitação não permitida. Atualize a página e tente novamente."})
            return
        try:
            session = self._verified_session()
        except FirebaseUnavailable as error:
            self._send_json(503, {"error": str(error)})
            return
        if not session:
            self._send_json(401, {"error": "Entre novamente para solicitar uma análise."})
            return
        rate_limit_key = rate_limit_client_key(
            self.client_address[0],
            self.headers.get("X-Forwarded-For", ""),
        )
        if not allow_request(rate_limit_key):
            self._send_json(429, {"error": "Muitas solicitações. Aguarde um minuto e tente novamente."})
            return
        payload = self._request_json(MAX_REQUEST_BYTES)
        if payload is None:
            return
        try:
            validate_analysis_payload(payload)
        except AnalysisError as error:
            self._send_json(400, {"error": str(error)})
            return

        api_key = os.environ.get("OPENAI_API_KEY")
        if not api_key:
            self._send_json(503, {"error": "A análise por IA não está configurada neste servidor."})
            return
        request = Request(
            OPENAI_URL,
            data=json.dumps(build_provider_request(payload)).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
            },
            method="POST",
        )
        try:
            with urlopen(request, timeout=30) as response:
                provider_result = json.loads(response.read().decode("utf-8"))
            result = validate_ai_result(json.loads(extract_output_text(provider_result)))
        except HTTPError as error:
            self.log_message("AI provider returned HTTP %s", error.code)
            self._send_json(502, {"error": "O serviço de análise não conseguiu processar a solicitação."})
            return
        except (URLError, TimeoutError, OSError):
            self._send_json(502, {"error": "Não foi possível conectar ao serviço de análise."})
            return
        except (json.JSONDecodeError, AnalysisError):
            self._send_json(502, {"error": "O serviço de análise retornou uma resposta inválida."})
            return
        self._send_json(200, result)

    def _import_database(self):
        try:
            import firebase_admin
            from firebase_admin import firestore
        except ImportError as error:
            raise FirebaseUnavailable(
                "O armazenamento de importações requer firebase-admin."
            ) from error
        get_firebase_admin_auth()
        return firestore.client(app=firebase_admin.get_app())

    def _handle_import_get(self, request_path):
        try:
            session = self._verified_session()
            if not session:
                self._send_json(401, {"error": "Entre novamente para acessar suas importações."})
                return
            database = self._import_database()
            if request_path == "/api/import/accounts":
                result = {"accounts": list_accounts(database, session["uid"])}
            elif request_path == "/api/import/categories":
                result = {"categories": list_categories(database, session["uid"])}
            else:
                result = {"imports": list_imports(database, session["uid"])}
            self._send_json(200, result)
        except FirebaseUnavailable as error:
            self._send_json(503, {"error": str(error)})
        except Exception:
            self.log_message("Import data query failed (%s)", request_path.rsplit("/", 1)[-1])
            self._send_json(500, {"error": "Não foi possível carregar os dados de importação."})

    def _handle_import_post(self, request_path):
        if not self._validate_same_origin_request():
            self._send_json(403, {"error": "Solicitação não permitida. Atualize a página e tente novamente."})
            return
        if not is_allowed_client_address(self.client_address[0]):
            self._send_json(403, {"error": "Este backend está disponível somente neste dispositivo."})
            return
        try:
            session = self._verified_session()
        except FirebaseUnavailable as error:
            self._send_json(503, {"error": str(error)})
            return
        if not session:
            self._send_json(401, {"error": "Entre novamente para acessar suas importações."})
            return
        payload = self._request_json(MAX_IMPORT_REQUEST_BYTES)
        if payload is None:
            return

        try:
            if request_path == "/api/import/accounts":
                database = self._import_database()
                account = create_account(database, session["uid"], payload)
                self._send_json(201, {"account": account})
                return
            if request_path == "/api/import/categories":
                database = self._import_database()
                category = create_category(database, session["uid"], payload)
                self._send_json(201, {"category": category})
                return
            if request_path == "/api/import/preview":
                self._create_import_preview(session["uid"], payload)
                return
            if request_path == "/api/import/check":
                database = self._import_database()
                self._check_import_duplicates(database, session["uid"], payload)
                return
            if request_path == "/api/import/commit":
                database = self._import_database()
                self._commit_statement_import(database, session["uid"], payload)
                return
            if request_path == "/api/import/undo":
                database = self._import_database()
                deleted_count = undo_import(database, session["uid"], payload.get("importId"))
                self._send_json(200, {"deletedCount": deleted_count, "status": "undone"})
                return
            self.send_error(404, "Not Found")
        except ImportFileError as error:
            self._send_json(400, {"error": str(error)})
        except ValueError as error:
            self._send_json(400, {"error": str(error)})
        except FirebaseUnavailable as error:
            self._send_json(503, {"error": str(error)})
        except Exception as error:
            self.log_message(
                "Statement import operation failed (%s)",
                type(error).__name__,
            )
            self._send_json(500, {"error": "Não foi possível concluir a operação de importação."})

    def _create_import_preview(self, user_id, payload):
        file_name = payload.get("fileName")
        encoded_contents = payload.get("content")
        column_mapping = payload.get("columnMapping")
        if (
            not isinstance(file_name, str)
            or not file_name.strip()
            or len(file_name) > 180
            or not isinstance(encoded_contents, str)
            or len(encoded_contents) > ((MAX_FILE_BYTES + 2) // 3) * 4
        ):
            raise ValueError("Arquivo ou nome de arquivo inválido.")
        safe_name = file_name.replace("\\", "/").rsplit("/", 1)[-1]
        if not safe_name or safe_name in {".", ".."}:
            raise ValueError("Nome de arquivo inválido.")
        try:
            contents = base64.b64decode(encoded_contents, validate=True)
        except (binascii.Error, ValueError) as error:
            raise ValueError("O arquivo enviado está em formato inválido.") from error
        if not contents or len(contents) > MAX_FILE_BYTES:
            raise ImportFileError("O arquivo está vazio ou excede o limite de 5 MB.")

        parsed = parse_statement(safe_name, contents, column_mapping)
        if parsed.get("needsMapping"):
            self._send_json(200, {
                "needsMapping": True,
                "format": parsed["format"],
                "headers": parsed["headers"],
                "sampleRows": parsed["sampleRows"],
                "suggestedMapping": parsed["suggestedMapping"],
                "rowCount": parsed["rowCount"],
                "fileName": safe_name,
                "fileSize": len(contents),
            })
            return

        preview_rows = []
        for item in parsed["transactions"]:
            suggestion = suggest_category(item["description"], item["type"])
            preview_rows.append({
                **item,
                "category": suggestion["category"] if suggestion["confidence"] >= 0.8 else "",
                "categorySuggestion": suggestion["category"] if suggestion["confidence"] >= 0.8 else None,
                "categoryConfidence": suggestion["confidence"],
                "duplicate": False,
            })
        dates = [item["date"] for item in preview_rows]
        token = secrets.token_urlsafe(32)
        now = time.monotonic()
        staged = {
            "userId": user_id,
            "createdAt": now,
            "fileName": safe_name,
            "format": parsed["format"],
            "fileSize": len(contents),
            "transactions": preview_rows,
        }
        with STAGED_IMPORTS_LOCK:
            for existing_token, value in list(STAGED_IMPORTS.items()):
                if now - value["createdAt"] >= STAGED_IMPORT_TTL_SECONDS:
                    del STAGED_IMPORTS[existing_token]
            if len(STAGED_IMPORTS) >= MAX_STAGED_IMPORTS:
                oldest = min(STAGED_IMPORTS, key=lambda key: STAGED_IMPORTS[key]["createdAt"])
                del STAGED_IMPORTS[oldest]
            STAGED_IMPORTS[token] = staged

        self._send_json(200, {
            "needsMapping": False,
            "previewToken": token,
            "fileName": safe_name,
            "format": parsed["format"],
            "fileSize": len(contents),
            "transactionCount": len(preview_rows),
            "period": {"from": min(dates), "to": max(dates)},
            "balance": parsed.get("balance"),
            "balanceDate": parsed.get("balanceDate"),
            "transactions": preview_rows,
        })

    def _get_staged_import(self, user_id, token):
        if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{30,100}", token):
            raise ValueError("A prévia expirou. Selecione o arquivo novamente.")
        with STAGED_IMPORTS_LOCK:
            staged = STAGED_IMPORTS.get(token)
            if not staged or time.monotonic() - staged["createdAt"] >= STAGED_IMPORT_TTL_SECONDS:
                STAGED_IMPORTS.pop(token, None)
                raise ValueError("A prévia expirou. Selecione o arquivo novamente.")
            if staged["userId"] != user_id:
                raise ValueError("A prévia pertence a outra sessão de usuário.")
            return staged

    def _check_import_duplicates(self, database, user_id, payload):
        staged = self._get_staged_import(user_id, payload.get("previewToken"))
        reviewed_rows = payload.get("rows")
        duplicates = check_import_duplicates(
            database,
            user_id,
            payload.get("accountId"),
            staged,
            reviewed_rows,
        )
        self._send_json(200, {
            "duplicates": duplicates,
            "duplicateCount": sum(duplicates),
            "addCount": len(duplicates) - sum(duplicates),
        })

    def _commit_statement_import(self, database, user_id, payload):
        token = payload.get("previewToken")
        staged = self._get_staged_import(user_id, token)
        account_id = payload.get("accountId")
        if (
            not isinstance(account_id, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,150}", account_id)
        ):
            raise ValueError("Selecione uma conta pertencente ao usuário autenticado.")
        account_snapshot = database.collection("users").document(user_id).collection(
            "accounts"
        ).document(account_id).get()
        if not account_snapshot.exists:
            raise ValueError("Selecione uma conta pertencente ao usuário autenticado.")
        staged_for_commit = {
            **staged,
            "accountName": account_snapshot.to_dict().get("name", ""),
        }
        result = commit_import(database, user_id, {
            "preview": staged_for_commit,
            "accountId": account_id,
            "rows": payload.get("rows"),
        })
        with STAGED_IMPORTS_LOCK:
            STAGED_IMPORTS.pop(token, None)
        self._send_json(200, {
            "importId": result["id"] if "id" in result else None,
            "foundCount": result["foundCount"],
            "importedCount": result["importedCount"],
            "duplicateCount": result["duplicateCount"],
            "status": result["status"],
        })

    def _session_cookie_header(self, value, max_age=SESSION_DURATION_SECONDS):
        secure = (
            self.headers.get("X-Forwarded-Proto") == "https"
            or os.environ.get("FINTRACK_COOKIE_SECURE") == "1"
        )
        secure_attribute = "; Secure" if secure else ""
        return (
            f"{SESSION_COOKIE_NAME}={value}; Path=/; Max-Age={max_age}; HttpOnly; "
            f"SameSite=Lax{secure_attribute}"
        )

    def _csrf_cookie_header(self, value, max_age=SESSION_DURATION_SECONDS):
        secure = (
            self.headers.get("X-Forwarded-Proto") == "https"
            or os.environ.get("FINTRACK_COOKIE_SECURE") == "1"
        )
        return (
            f"{CSRF_COOKIE_NAME}={value}; Path=/; Max-Age={max_age}; SameSite=Strict"
            f"{'; Secure' if secure else ''}"
        )

    def _get_session_cookie(self):
        try:
            cookies = SimpleCookie(self.headers.get("Cookie", ""))
            return cookies[SESSION_COOKIE_NAME].value
        except (KeyError, ValueError):
            return None

    def _verified_session(self):
        session_cookie = self._get_session_cookie()
        if not session_cookie:
            return None
        auth, firebase_error = get_firebase_admin_auth()
        try:
            return auth.verify_session_cookie(session_cookie, check_revoked=True)
        except (ValueError, firebase_error):
            return None

    def _send_session_status(self):
        try:
            session = self._verified_session()
        except FirebaseUnavailable as error:
            self._send_json(503, {"error": str(error)})
            return
        if not session:
            self._send_json(200, {"authenticated": False})
            return
        self._send_json(
            200,
            {"authenticated": True, "uid": session["uid"], "email": session.get("email", "")},
        )

    def _send_json(self, status, result, extra_headers=()):
        content = json.dumps(result, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(content)))
        for header in extra_headers:
            self.send_header("Set-Cookie", header)
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, format_string, *args):
        super().log_message(format_string, *args)


def main():
    port = int(os.environ.get("PORT", os.environ.get("FINTRACK_PORT", "8000")))
    host = "0.0.0.0" if is_public_deployment() else "127.0.0.1"
    server = ThreadingHTTPServer((host, port), FinTrackHandler)
    print(f"FinTrack disponível em http://{host}:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor FinTrack encerrado.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
