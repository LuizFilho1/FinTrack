import hashlib
import math
import re
import unicodedata
import uuid
from datetime import datetime, timezone

from firebase_admin import firestore
from google.cloud.firestore import transactional

from services.statement_importer import MAX_DESCRIPTION_LENGTH


MAX_IMPORT_ROWS = 400
ACCOUNT_TYPES = {"checking", "savings", "credit", "cash", "other"}
DEFAULT_CATEGORIES = {
    "income": {"Salário", "Freelance", "Vendas", "Outros"},
    "expense": {
        "Alimentação", "Transporte", "Educação", "Saúde",
        "Lazer", "Moradia", "Compras", "Outros",
    },
}


def _account_collection(db, user_id):
    return db.collection("users").document(user_id).collection("accounts")


def _imports_collection(db, user_id):
    return db.collection("users").document(user_id).collection("imports")


def _transactions_collection(db, user_id):
    return db.collection("users").document(user_id).collection("transactions")


def _categories_collection(db, user_id):
    return db.collection("users").document(user_id).collection("categories")


def _normalize(text):
    value = unicodedata.normalize("NFKD", text.casefold())
    return "".join(char for char in value if not unicodedata.combining(char))


def _validate_account(payload):
    name = payload.get("name")
    institution = payload.get("institution")
    account_type = payload.get("type")
    identifier = payload.get("identifier", "")
    if (
        not isinstance(name, str)
        or not name.strip()
        or len(name.strip()) > 60
        or not isinstance(institution, str)
        or not institution.strip()
        or len(institution.strip()) > 80
        or account_type not in ACCOUNT_TYPES
        or not isinstance(identifier, str)
        or len(identifier.strip()) > 40
    ):
        raise ValueError("Informe um nome, instituição e tipo de conta válidos.")
    return {
        "name": name.strip(),
        "institution": institution.strip(),
        "type": account_type,
        "identifier": identifier.strip(),
    }


def list_accounts(db, user_id):
    accounts = []
    for snapshot in _account_collection(db, user_id).stream():
        accounts.append({"id": snapshot.id, **snapshot.to_dict()})
    return accounts


def create_account(db, user_id, payload):
    account = _validate_account(payload)
    reference = _account_collection(db, user_id).document()
    account["createdAt"] = firestore.SERVER_TIMESTAMP
    reference.create(account)
    account.pop("createdAt")
    return {"id": reference.id, **account}


def list_imports(db, user_id):
    imports = []
    for snapshot in _imports_collection(db, user_id).order_by(
        "importedAt", direction=firestore.Query.DESCENDING
    ).limit(100).stream():
        record = snapshot.to_dict()
        record["importedAt"] = (
            record["importedAt"].isoformat()
            if hasattr(record.get("importedAt"), "isoformat")
            else ""
        )
        imports.append({"id": snapshot.id, **record})
    return imports


def list_categories(db, user_id):
    categories = []
    for snapshot in _categories_collection(db, user_id).stream():
        categories.append({"id": snapshot.id, **snapshot.to_dict()})
    return categories


def create_category(db, user_id, payload):
    name = payload.get("name")
    category_type = payload.get("type")
    if (
        not isinstance(name, str)
        or not name.strip()
        or len(name.strip()) > 40
        or category_type not in {"income", "expense"}
    ):
        raise ValueError("Informe um nome e um tipo de categoria válidos.")
    normalized_name = _normalize(name.strip())
    if name.strip() in DEFAULT_CATEGORIES[category_type]:
        raise ValueError("Essa categoria já existe.")
    category_id = hashlib.sha256(
        f"{category_type}\0{normalized_name}".encode("utf-8")
    ).hexdigest()[:40]
    reference = _categories_collection(db, user_id).document(category_id)
    if reference.get().exists:
        raise ValueError("Essa categoria já existe.")
    category = {"name": name.strip(), "type": category_type}
    reference.create(category)
    return {"id": category_id, **category}


def _validate_reviewed_rows(rows, originals, custom_categories=()):
    if not isinstance(rows, list) or len(rows) != len(originals) or len(rows) > MAX_IMPORT_ROWS:
        raise ValueError("A prévia expirou ou os dados revisados não correspondem ao arquivo.")
    reviewed = []
    for row, original in zip(rows, originals, strict=True):
        if not isinstance(row, dict):
            raise ValueError("Uma transação revisada possui formato inválido.")
        date = row.get("date")
        description = row.get("description")
        amount = row.get("amount")
        transaction_type = row.get("type")
        category = row.get("category")
        if category is None or (isinstance(category, str) and not category.strip()):
            category = "Outros"
        amount_is_finite = False
        if not isinstance(amount, bool) and isinstance(amount, (int, float)):
            try:
                amount_is_finite = math.isfinite(amount)
            except OverflowError:
                amount_is_finite = False
        if (
            not isinstance(date, str)
            or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date)
            or not isinstance(description, str)
            or not description.strip()
            or len(description.strip()) > MAX_DESCRIPTION_LENGTH
            or isinstance(amount, bool)
            or not isinstance(amount, (int, float))
            or not amount_is_finite
            or amount <= 0
            or transaction_type not in {"income", "expense"}
            or not isinstance(category, str)
            or not category.strip()
            or len(category.strip()) > 40
            or (
                category.strip() not in DEFAULT_CATEGORIES[transaction_type]
                and (category.strip(), transaction_type) not in custom_categories
            )
        ):
            raise ValueError("Corrija data, descrição, valor, tipo e categoria das transações.")
        try:
            if datetime.strptime(date, "%Y-%m-%d").date().isoformat() != date:
                raise ValueError
        except ValueError as error:
            raise ValueError("Uma data revisada não existe no calendário.") from error
        reviewed.append({
            "date": date,
            "description": description.strip(),
            "amount": round(float(amount), 2),
            "type": transaction_type,
            "category": category.strip(),
            "externalId": original.get("externalId"),
            "sourceFingerprint": original.get("fingerprint"),
        })
    return reviewed


def _transaction_ids(user_id, account_id, rows):
    occurrences = {}
    identifiers = []
    for row in rows:
        occurrence_key = (
            f"{row['date']}\0{_normalize(row['description'])}\0"
            f"{row['amount']:.2f}\0{row['type']}"
        )
        occurrence = occurrences.get(occurrence_key, 0)
        occurrences[occurrence_key] = occurrence + 1
        identifiers.append(_dedupe_id(user_id, account_id, row, occurrence))
    return identifiers


def _dedupe_id(user_id, account_id, row, occurrence):
    external_id = row.get("externalId")
    if external_id and external_id != row.get("sourceFingerprint", external_id):
        identity = f"ofx\0{external_id}"
    else:
        normalized_description = _normalize(row["description"])
        identity = (
            f"csv\0{row['date']}\0{normalized_description}\0"
            f"{row['amount']:.2f}\0{row['type']}\0{occurrence}"
        )
    digest = hashlib.sha256(
        f"{user_id}\0{account_id}\0{identity}".encode("utf-8")
    ).hexdigest()
    return f"imp_{digest}"


def check_import_duplicates(db, user_id, account_id, preview, rows):
    if not isinstance(account_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,150}", account_id):
        raise ValueError("Selecione uma conta válida antes de conferir duplicidades.")
    if not isinstance(preview, dict):
        raise ValueError("A prévia da importação expirou. Selecione o arquivo novamente.")
    custom_categories = {
        (item.get("name"), item.get("type"))
        for item in list_categories(db, user_id)
    }
    reviewed_rows = _validate_reviewed_rows(
        rows,
        preview.get("transactions"),
        custom_categories,
    )
    account_ref = _account_collection(db, user_id).document(account_id)
    if not account_ref.get().exists:
        raise ValueError("A conta selecionada não pertence a este usuário.")
    identifiers = _transaction_ids(user_id, account_id, reviewed_rows)
    references = [_transactions_collection(db, user_id).document(item) for item in identifiers]
    snapshots = {
        snapshot.reference.path: snapshot
        for snapshot in db.get_all(references)
        if snapshot is not None
    }
    return [
        snapshots[reference.path].exists if reference.path in snapshots else False
        for reference in references
    ]


def commit_import(db, user_id, payload):
    account_id = payload.get("accountId")
    preview = payload.get("preview")
    rows = payload.get("rows")
    if not isinstance(account_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,150}", account_id):
        raise ValueError("Selecione uma conta válida antes de importar.")
    if not isinstance(preview, dict):
        raise ValueError("A prévia da importação expirou. Selecione o arquivo novamente.")
    account_ref = _account_collection(db, user_id).document(account_id)
    if not account_ref.get().exists:
        raise ValueError("A conta selecionada não pertence a este usuário.")
    original_rows = preview.get("transactions")
    custom_categories = {
        (item.get("name"), item.get("type"))
        for item in list_categories(db, user_id)
    }
    reviewed_rows = _validate_reviewed_rows(rows, original_rows, custom_categories)
    if not reviewed_rows:
        raise ValueError("Não há transações para importar.")

    transaction_ids = _transaction_ids(user_id, account_id, reviewed_rows)
    transaction_refs = [
        _transactions_collection(db, user_id).document(item)
        for item in transaction_ids
    ]
    documents = []
    for row in reviewed_rows:
        documents.append({
            "description": row["description"],
            "amount": row["amount"],
            "type": row["type"],
            "category": row["category"],
            "date": row["date"],
            "accountId": account_id,
            "source": preview["format"],
            "externalId": row["externalId"],
        })

    import_id = uuid.uuid4().hex
    import_ref = _imports_collection(db, user_id).document(import_id)
    metadata = {
        "id": import_id,
        "fileName": preview["fileName"],
        "format": preview["format"],
        "accountId": account_id,
        "accountName": preview["accountName"],
        "importedAt": datetime.now(timezone.utc),
        "foundCount": len(reviewed_rows),
        "importedCount": 0,
        "duplicateCount": 0,
        "status": "completed",
        "transactionIds": [],
    }
    transaction = db.transaction(max_attempts=5)

    @transactional
    def persist(transaction):
        account_snapshot = next(transaction.get(account_ref))
        if not account_snapshot.exists:
            raise ValueError("A conta selecionada não existe mais.")
        snapshots = {
            snapshot.reference.path: snapshot
            for snapshot in transaction.get_all(transaction_refs)
            if snapshot is not None
        }
        added_ids = []
        duplicate_count = 0
        for reference, document in zip(transaction_refs, documents, strict=True):
            snapshot = snapshots.get(reference.path)
            if snapshot is not None and snapshot.exists:
                duplicate_count += 1
                continue
            transaction.create(reference, {
                **document,
                "importId": import_id,
                "createdAt": firestore.SERVER_TIMESTAMP,
            })
            added_ids.append(reference.id)
        result = {
            **metadata,
            "accountName": account_snapshot.to_dict().get("name", ""),
            "importedCount": len(added_ids),
            "duplicateCount": duplicate_count,
            "transactionIds": added_ids,
        }
        transaction.create(import_ref, {key: value for key, value in result.items() if key != "id"})
        return result

    return persist(transaction)


def undo_import(db, user_id, import_id):
    if not isinstance(import_id, str) or not re.fullmatch(r"[A-Fa-f0-9]{32}", import_id):
        raise ValueError("Identificador de importação inválido.")
    import_ref = _imports_collection(db, user_id).document(import_id)
    transaction_collection = _transactions_collection(db, user_id)
    transaction = db.transaction(max_attempts=5)

    @transactional
    def undo(transaction):
        import_snapshot = next(transaction.get(import_ref))
        if not import_snapshot.exists:
            raise ValueError("A importação não foi encontrada.")
        metadata = import_snapshot.to_dict()
        if metadata.get("status") == "undone":
            raise ValueError("Esta importação já foi desfeita.")
        ids = metadata.get("transactionIds", [])
        if not isinstance(ids, list) or len(ids) > MAX_IMPORT_ROWS:
            raise ValueError("Os detalhes desta importação são inválidos.")
        references = [transaction_collection.document(item) for item in ids]
        snapshots = {
            snapshot.reference.path: snapshot
            for snapshot in transaction.get_all(references)
            if snapshot is not None
        } if references else {}
        deleted_count = 0
        for reference in references:
            snapshot = snapshots.get(reference.path)
            if (
                snapshot is not None
                and snapshot.exists
                and snapshot.to_dict().get("importId") == import_id
            ):
                transaction.delete(reference)
                deleted_count += 1
        transaction.update(import_ref, {
            "status": "undone",
            "undoneAt": datetime.now(timezone.utc),
            "deletedCount": deleted_count,
        })
        return deleted_count

    return undo(transaction)
