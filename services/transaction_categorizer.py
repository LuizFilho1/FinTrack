import re
import unicodedata


RULES = (
    (("salario", "folha de pagamento", "payroll"), "Salário", "income", 0.96),
    (("freelance", "consultoria", "servicos prestados"), "Freelance", "income", 0.9),
    (("venda", "vendas", "marketplace"), "Vendas", "income", 0.82),
    (("supermercado", "mercado", "hortifruti", "restaurante", "ifood", "padaria", "lanchonete"), "Alimentação", "expense", 0.88),
    (("farmacia", "drogaria", "hospital", "clinica", "laboratorio"), "Saúde", "expense", 0.9),
    (("posto", "combustivel", "uber", "99app", "estacionamento", "metro", "onibus", "pedagio"), "Transporte", "expense", 0.86),
    (("escola", "universidade", "curso", "livraria"), "Educação", "expense", 0.84),
    (("netflix", "spotify", "cinema", "teatro", "streaming", "show"), "Lazer", "expense", 0.82),
    (("aluguel", "condominio", "energia", "agua", "gas residencial"), "Moradia", "expense", 0.85),
    (("amazon", "magazine luiza", "loja", "shopping"), "Compras", "expense", 0.78),
)


def _normalize(value):
    normalized = unicodedata.normalize("NFKD", value.casefold())
    return "".join(character for character in normalized if not unicodedata.combining(character))


def suggest_category(description, transaction_type):
    normalized = _normalize(description)
    for terms, category, expected_type, confidence in RULES:
        if expected_type == transaction_type and any(
            re.search(rf"(?<!\w){re.escape(_normalize(term))}(?!\w)", normalized)
            for term in terms
        ):
            return {"category": category, "confidence": confidence}
    return {"category": None, "confidence": 0}
