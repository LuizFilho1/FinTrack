const currency = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const dateFormatter = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "short", year: "numeric" });

export function formatCurrency(amount) {
  return currency.format(amount);
}

export function formatDate(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  return dateFormatter.format(new Date(year, month - 1, day));
}

export function renderTransactions(transactions, list, { limit = Infinity, actions = true } = {}) {
  list.replaceChildren();

  [...transactions]
    .sort((first, second) => second.date.localeCompare(first.date))
    .slice(0, limit)
    .forEach((transaction) => {
      const item = document.createElement("article");
      item.className = "transaction-item";
      const symbol = document.createElement("span");
      symbol.className = `transaction-symbol is-${transaction.type}`;
      symbol.setAttribute("aria-hidden", "true");
      symbol.innerHTML = transaction.type === "income"
        ? '<svg viewBox="0 0 24 24"><path d="M7 17 17 7M7 7h10v10" /></svg>'
        : '<svg viewBox="0 0 24 24"><path d="M7 7 17 17M17 7v10H7" /></svg>';

      const details = document.createElement("div");
      details.className = "transaction-details";
      const description = document.createElement("p");
      description.className = "transaction-description";
      description.textContent = transaction.description;
      const date = document.createElement("p");
      date.className = "transaction-date";
      date.textContent = `${formatDate(transaction.date)} · ${transaction.category}`;
      details.append(description, date);

      const amount = document.createElement("p");
      amount.className = `transaction-amount is-${transaction.type}`;
      amount.textContent = `${transaction.type === "income" ? "+" : "−"} ${formatCurrency(transaction.amount)}`;
      item.append(symbol, details, amount);
      if (actions) {
        const actionButtons = document.createElement("div");
        actionButtons.className = "transaction-actions";
        const editButton = document.createElement("button");
        editButton.className = "transaction-action";
        editButton.type = "button";
        editButton.dataset.editTransaction = transaction.id;
        editButton.setAttribute("aria-label", `Editar ${transaction.description}`);
        editButton.title = "Editar transação";
        editButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5 5 5M4 20l4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z" /></svg>';
        const deleteButton = document.createElement("button");
        deleteButton.className = "transaction-action is-delete";
        deleteButton.type = "button";
        deleteButton.dataset.deleteTransaction = transaction.id;
        deleteButton.setAttribute("aria-label", `Excluir ${transaction.description}`);
        deleteButton.title = "Excluir transação";
        deleteButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3" /></svg>';
        actionButtons.append(editButton, deleteButton);
        item.append(actionButtons);
      }
      list.append(item);
    });
}

export function calculateTotals(transactions) {
  return transactions.reduce((totals, transaction) => {
    totals[transaction.type] += transaction.amount;
    return totals;
  }, { income: 0, expense: 0 });
}
