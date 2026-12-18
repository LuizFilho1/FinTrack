import csv
import hashlib
import io
import math
import re
import unicodedata
from datetime import datetime
from decimal import Decimal, InvalidOperation


MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_TRANSACTIONS = 400
MAX_DESCRIPTION_LENGTH = 160
SUPPORTED_TYPES = {"ofx", "csv"}

HEADER_ALIASES = {
    "date": {"data", "date", "data da transacao", "data da compra", "dt"},
    "description": {"descricao", "description", "historico", "detalhe", "memo", "estabelecimento", "lancamento"},
    "amount": {"valor", "amount", "value", "valor da transacao", "valor total"},
    "type": {"tipo", "type", "natureza", "operacao", "movimento"},
}
DATE_FORMATS = (
    "%Y-%m-%d",
    "%d/%m/%Y",
    "%d-%m-%Y",
    "%d.%m.%Y",
    "%Y/%m/%d",
    "%d/%m/%y",
)


class ImportFileError(ValueError):
    pass


def _decode(contents):
    for encoding in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return contents.decode(encoding)
        except UnicodeDecodeError:
            continue
    raise ImportFileError("Não foi possível ler a codificação do arquivo.")


def _normalize_header(value):
    text = unicodedata.normalize("NFKD", value.strip().casefold())
    text = "".join(char for char in text if not unicodedata.combining(char))
    return re.sub(r"[^a-z0-9]+", " ", text).strip()


def _parse_date(value):
    value = value.strip()
    for date_format in DATE_FORMATS:
        try:
            return datetime.strptime(value, date_format).date().isoformat()
        except ValueError:
            continue
    raise ImportFileError("Uma data do arquivo está em formato inválido.")


def _parse_amount(value):
    raw = re.sub(r"(?i)\s*(BRL|R\$|USD|US\$|EUR)\s*", "", value.strip())
    raw = raw.replace("\u00a0", "").replace(" ", "")
    if not raw:
        raise ImportFileError("Um valor do arquivo está vazio.")
    if not re.fullmatch(r"\(?[+-]?[0-9.,]+\)?", raw):
        raise ImportFileError("Um valor do arquivo contém caracteres inválidos.")

    parenthesized = raw.startswith("(") and raw.endswith(")")
    negative = raw.startswith("-") or parenthesized
    raw = raw[1:-1] if parenthesized else raw
    if raw.startswith(("-", "+")):
        raw = raw[1:]
    if not raw or not re.fullmatch(r"[0-9.,]+", raw):
        raise ImportFileError("Um valor do arquivo é inválido.")
    if "," in raw and "." in raw:
        decimal_separator = "," if raw.rfind(",") > raw.rfind(".") else "."
        grouping_separator = "." if decimal_separator == "," else ","
        integer, fraction = raw.rsplit(decimal_separator, 1)
        integer_groups = integer.split(grouping_separator)
        if (
            not 1 <= len(fraction) <= 2
            or not fraction.isdigit()
            or len(integer_groups[0]) > 3
            or not 1 <= len(integer_groups[0])
            or not integer_groups[0].isdigit()
            or any(len(group) != 3 or not group.isdigit() for group in integer_groups[1:])
        ):
            raise ImportFileError("Um valor do arquivo possui separadores inválidos.")
        raw = "".join(integer_groups) + "." + fraction
    elif "," in raw or "." in raw:
        separator = "," if "," in raw else "."
        groups = raw.split(separator)
        if len(groups) == 2:
            if not all(group.isdigit() for group in groups):
                raise ImportFileError("Um valor do arquivo possui separadores inválidos.")
            if len(groups[1]) == 3 and 1 <= len(groups[0]) <= 3:
                raw = "".join(groups)
            elif 1 <= len(groups[1]) <= 2:
                raw = ".".join(groups)
            else:
                raise ImportFileError("Um valor do arquivo possui separadores inválidos.")
        else:
            if (
                len(groups[0]) < 1
                or len(groups[0]) > 3
                or not groups[0].isdigit()
                or any(len(group) != 3 or not group.isdigit() for group in groups[1:])
            ):
                raise ImportFileError("Um valor do arquivo possui separadores inválidos.")
            raw = "".join(groups)

    try:
        amount = Decimal(raw)
    except InvalidOperation as error:
        raise ImportFileError("Um valor do arquivo é inválido.") from error
    if not amount.is_finite() or amount == 0:
        raise ImportFileError("Os valores das transações devem ser diferentes de zero.")
    try:
        amount = abs(amount).quantize(Decimal("0.01"))
        result = float(-amount if negative else amount)
    except (InvalidOperation, OverflowError) as error:
        raise ImportFileError("Um valor do arquivo excede o limite permitido.") from error
    if not math.isfinite(result) or result == 0:
        raise ImportFileError("Um valor do arquivo excede o limite permitido.")
    return result


def _transaction(date, description, amount, external_id=None, type_hint=None, occurrence=0):
    description = re.sub(r"\s+", " ", description).strip()
    if not description or len(description) > MAX_DESCRIPTION_LENGTH:
        raise ImportFileError("Uma descrição está vazia ou excede o limite permitido.")
    if not isinstance(amount, (int, float)) or not math.isfinite(amount) or not amount:
        raise ImportFileError("Um valor de transação é inválido.")
    transaction_type = "income" if amount > 0 else "expense"
    normalized = unicodedata.normalize("NFKC", description).casefold()
    basis = external_id or f"{date}\0{normalized}\0{abs(amount):.2f}\0{occurrence}"
    fingerprint = hashlib.sha256(basis.encode("utf-8")).hexdigest()
    return {
        "date": date,
        "description": description,
        "amount": round(abs(amount), 2),
        "type": transaction_type,
        "externalId": external_id or fingerprint,
        "fingerprint": fingerprint,
        "typeHint": type_hint,
    }


def parse_ofx(contents):
    text = _decode(contents)
    if "<OFX" not in text.upper() or "<STMTTRN>" not in text.upper():
        raise ImportFileError("O arquivo não contém uma estrutura OFX de transações válida.")
    statement_blocks = re.findall(r"<STMTTRN>(.*?)(?:</STMTTRN>|(?=<STMTTRN>|</BANKTRANLIST>))", text, re.I | re.S)
    if not statement_blocks:
        raise ImportFileError("Nenhuma transação foi encontrada no arquivo OFX.")
    if len(statement_blocks) > MAX_TRANSACTIONS:
        raise ImportFileError("O arquivo excede o limite de 400 transações por importação.")

    transactions = []
    seen = set()
    for block in statement_blocks:
        values = {}
        for key in ("DTPOSTED", "TRNAMT", "FITID", "NAME", "MEMO"):
            match = re.search(rf"<{key}>\s*([^<\r\n]+)", block, re.I)
            if match:
                values[key] = match.group(1).strip()
        if not {"DTPOSTED", "TRNAMT"}.issubset(values):
            raise ImportFileError("Uma transação OFX não possui data ou valor.")
        date_match = re.match(r"\d{8}", values["DTPOSTED"])
        if not date_match:
            raise ImportFileError("Uma data do arquivo OFX está em formato inválido.")
        date = datetime.strptime(date_match.group(), "%Y%m%d").date().isoformat()
        try:
            amount = Decimal(values["TRNAMT"])
        except InvalidOperation as error:
            raise ImportFileError("Um valor do arquivo OFX está em formato inválido.") from error
        if not amount.is_finite() or amount == 0:
            raise ImportFileError("Os valores das transações devem ser diferentes de zero.")
        description = values.get("NAME") or values.get("MEMO", "")
        if values.get("MEMO") and values.get("NAME"):
            description = f"{description} — {values['MEMO']}"
        external_id = values.get("FITID")
        if external_id and len(external_id) > 200:
            raise ImportFileError("Um identificador OFX excede o limite permitido.")
        if external_id and external_id in seen:
            continue
        if external_id:
            seen.add(external_id)
        transactions.append(_transaction(date, description, float(amount), external_id))
    if not transactions:
        raise ImportFileError("O arquivo não contém transações novas.")
    return transactions


def detect_csv_columns(headers):
    normalized = [_normalize_header(header) for header in headers]
    mapping = {}
    for field, aliases in HEADER_ALIASES.items():
        match = next(
            (index for index, value in enumerate(normalized) if value in aliases),
            None,
        )
        if match is not None:
            mapping[field] = match
    return mapping


def parse_csv(contents, column_mapping=None):
    text = _decode(contents)
    sample = text[:8192]
    if not sample.strip():
        raise ImportFileError("O arquivo CSV está vazio.")
    try:
        dialect = csv.Sniffer().sniff(sample, delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel
    rows = list(csv.reader(io.StringIO(text), dialect))
    if len(rows) < 2:
        raise ImportFileError("O CSV precisa conter cabeçalhos e ao menos uma transação.")
    headers = [header.strip() for header in rows[0]]
    if not headers or any(not header for header in headers):
        raise ImportFileError("O cabeçalho do CSV contém uma coluna sem nome.")
    data_rows = rows[1:]
    if len(data_rows) > MAX_TRANSACTIONS:
        raise ImportFileError("O arquivo excede o limite de 400 transações por importação.")
    if column_mapping is not None and not isinstance(column_mapping, dict):
        raise ImportFileError("O mapeamento de colunas do CSV é inválido.")
    mapping = column_mapping if column_mapping is not None else detect_csv_columns(headers)
    if any(field not in HEADER_ALIASES for field in mapping):
        raise ImportFileError("O mapeamento de colunas do CSV é inválido.")
    if not all(field in mapping for field in ("date", "description", "amount")):
        return {
            "needsMapping": True,
            "headers": headers,
            "sampleRows": data_rows[:5],
            "suggestedMapping": mapping,
            "rowCount": len(data_rows),
        }
    if any(
        isinstance(index, bool)
        or not isinstance(index, int)
        or not 0 <= index < len(headers)
        for index in mapping.values()
    ):
        raise ImportFileError("O mapeamento de colunas do CSV é inválido.")
    if len(set(mapping.values())) != len(mapping):
        raise ImportFileError("Cada campo do CSV deve usar uma coluna diferente.")

    transactions = []
    occurrences = {}
    for row in data_rows:
        if not row or not any(cell.strip() for cell in row):
            continue
        if len(row) != len(headers):
            raise ImportFileError("Uma linha do CSV possui quantidade inesperada de colunas.")
        date = _parse_date(row[mapping["date"]])
        description = row[mapping["description"]].strip()
        amount = _parse_amount(row[mapping["amount"]])
        type_hint = row[mapping["type"]].strip() if "type" in mapping else None
        if type_hint:
            normalized_hint = _normalize_header(type_hint)
            if normalized_hint in {"receita", "credito", "entrada", "income", "credit"}:
                amount = abs(amount)
            elif normalized_hint in {"despesa", "debito", "saida", "expense", "debit"}:
                amount = -abs(amount)
        normalized = unicodedata.normalize("NFKC", description).casefold()
        occurrence_key = f"{date}\0{normalized}\0{abs(amount):.2f}"
        occurrence = occurrences.get(occurrence_key, 0)
        occurrences[occurrence_key] = occurrence + 1
        transactions.append(_transaction(date, description, amount, type_hint=type_hint, occurrence=occurrence))
    if not transactions:
        raise ImportFileError("Nenhuma transação válida foi encontrada no CSV.")
    return {"needsMapping": False, "transactions": transactions}


def parse_statement(file_name, contents, column_mapping=None):
    if len(contents) > MAX_FILE_BYTES:
        raise ImportFileError("O arquivo excede o limite de 5 MB.")
    if not contents:
        raise ImportFileError("O arquivo está vazio.")
    extension = file_name.rsplit(".", 1)[-1].lower() if "." in file_name else ""
    if extension == "ofx":
        decoded = _decode(contents)
        amount_match = re.search(r"<BALAMT>\s*([^<\r\n]+)", decoded, re.I)
        date_match = re.search(r"<DTASOF>\s*(\d{8})", decoded, re.I)
        balance = None
        if amount_match:
            try:
                parsed_balance = Decimal(amount_match.group(1).strip())
                if parsed_balance.is_finite():
                    balance = float(parsed_balance)
            except InvalidOperation as error:
                raise ImportFileError("O saldo final do arquivo OFX está inválido.") from error
            if balance is not None and not math.isfinite(balance):
                raise ImportFileError("O saldo final do arquivo OFX está fora do limite permitido.")
        balance_date = (
            datetime.strptime(date_match.group(1), "%Y%m%d").date().isoformat()
            if date_match
            else None
        )
        return {
            "format": "OFX",
            "transactions": parse_ofx(contents),
            "balance": balance,
            "balanceDate": balance_date,
        }
    if extension == "csv":
        return {"format": "CSV", **parse_csv(contents, column_mapping)}
    raise ImportFileError("Formato não suportado. Selecione um arquivo OFX ou CSV.")
