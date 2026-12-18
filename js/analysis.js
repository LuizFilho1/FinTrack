import { formatCurrency } from "./transactions.js";
import { renderExpenseAnalysisCharts } from "./charts.js";

const MONTH_FORMATTER = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" });
const DATE_TIME_FORMATTER = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "medium",
  timeStyle: "short",
});

function monthKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function getMonthPeriods(now) {
  return Array.from({ length: 6 }, (_, index) => {
    const date = new Date(now.getFullYear(), now.getMonth() - 5 + index, 1);
    return {
      key: monthKey(date),
      label: MONTH_FORMATTER.format(date),
      date,
      income: 0,
      expense: 0,
      expenseTransactions: 0,
      expenseDays: new Set(),
      categories: new Map(),
    };
  });
}

function getDateParts(dateString) {
  const [year, month, day] = dateString.split("-").map(Number);
  return { year, month: month - 1, day };
}

function getMonthTotals(transactions, monthDate, throughDay) {
  const month = monthKey(monthDate);
  const result = { expense: 0, expenseTransactions: 0, expenseDays: new Set(), categories: new Map() };
  transactions.forEach((transaction) => {
    if (transaction.type !== "expense") return;
    const { year, month: transactionMonth, day } = getDateParts(transaction.date);
    if (monthKey(new Date(year, transactionMonth, 1)) !== month || day > throughDay) return;
    result.expense += transaction.amount;
    result.expenseTransactions += 1;
    result.expenseDays.add(day);
    result.categories.set(
      transaction.category,
      (result.categories.get(transaction.category) ?? 0) + transaction.amount,
    );
  });
  return result;
}

function categoriesToArray(categories) {
  return [...categories.entries()]
    .map(([category, amount]) => ({ category, amount: Number(amount.toFixed(2)) }))
    .sort((first, second) => second.amount - first.amount);
}

export function analyzeTransactions(transactions, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const periods = getMonthPeriods(today);

  transactions.forEach((transaction) => {
    const { year, month, day } = getDateParts(transaction.date);
    const transactionDate = new Date(year, month, day);
    if (transactionDate > today) return;
    const period = periods.find((entry) => entry.key === monthKey(transactionDate));
    if (!period) return;

    if (transaction.type === "income") {
      period.income += transaction.amount;
      return;
    }
    period.expense += transaction.amount;
    period.expenseTransactions += 1;
    period.expenseDays.add(day);
    period.categories.set(
      transaction.category,
      (period.categories.get(transaction.category) ?? 0) + transaction.amount,
    );
  });

  const current = periods.at(-1);
  const previousMonthDate = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const previousThroughDay = Math.min(today.getDate(), new Date(
    previousMonthDate.getFullYear(),
    previousMonthDate.getMonth() + 1,
    0,
  ).getDate());
  const previousComparable = getMonthTotals(transactions, previousMonthDate, previousThroughDay);
  const hasPreviousExpenseData = previousComparable.expenseTransactions > 0;
  const changeAmount = current.expense - previousComparable.expense;
  const changePercent = hasPreviousExpenseData
    ? (changeAmount / previousComparable.expense) * 100
    : null;
  const commitmentPercent = current.income > 0
    ? (current.expense / current.income) * 100
    : null;
  const forecastAvailable = current.expenseTransactions >= 5 && current.expenseDays.size >= 3;
  const daysInMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const forecast = forecastAvailable
    ? (current.expense / today.getDate()) * daysInMonth
    : null;

  const monthData = periods.map((period) => ({
    month: period.key,
    label: period.label,
    income: Number(period.income.toFixed(2)),
    expense: Number(period.expense.toFixed(2)),
    categories: categoriesToArray(period.categories),
  }));
  const topCategories = categoriesToArray(current.categories).slice(0, 5);
  const opportunities = topCategories
    .map((category) => {
      const previousAmount = previousComparable.categories.get(category.category) ?? 0;
      if (previousAmount <= 0 || category.amount <= previousAmount) return null;
      return {
        category: category.category,
        increase: Number((category.amount - previousAmount).toFixed(2)),
        percent: Number((((category.amount - previousAmount) / previousAmount) * 100).toFixed(1)),
      };
    })
    .filter(Boolean)
    .sort((first, second) => second.increase - first.increase);

  const recentTransactionCount = transactions.filter((transaction) => {
    const { year, month } = getDateParts(transaction.date);
    const date = new Date(year, month, 1);
    return date >= periods[0].date && date <= today;
  }).length;

  return {
    current: {
      month: current.key,
      label: current.label,
      income: Number(current.income.toFixed(2)),
      expense: Number(current.expense.toFixed(2)),
      categories: topCategories,
      expenseTransactions: current.expenseTransactions,
      expenseDays: current.expenseDays.size,
      daysElapsed: today.getDate(),
      daysInMonth,
    },
    previous: {
      month: monthKey(previousMonthDate),
      label: MONTH_FORMATTER.format(previousMonthDate),
      expense: Number(previousComparable.expense.toFixed(2)),
      categories: categoriesToArray(previousComparable.categories),
      expenseTransactions: previousComparable.expenseTransactions,
      daysCompared: previousThroughDay,
      hasData: hasPreviousExpenseData,
    },
    comparison: {
      changeAmount: Number(changeAmount.toFixed(2)),
      changePercent: changePercent === null ? null : Number(changePercent.toFixed(1)),
      direction: changeAmount > 0 ? "increase" : changeAmount < 0 ? "decrease" : "stable",
    },
    commitmentPercent: commitmentPercent === null ? null : Number(commitmentPercent.toFixed(1)),
    forecast: forecast === null ? null : Number(forecast.toFixed(2)),
    forecastAvailable,
    opportunities,
    monthData,
    lowData: recentTransactionCount < 5,
    analyzedAt: new Date().toISOString(),
  };
}

export function buildAiPayload(analysis) {
  return {
    currency: "BRL",
    currentMonth: {
      month: analysis.current.month,
      daysElapsed: analysis.current.daysElapsed,
      daysInMonth: analysis.current.daysInMonth,
      income: analysis.current.income,
      expense: analysis.current.expense,
      expenseTransactions: analysis.current.expenseTransactions,
      expenseDays: analysis.current.expenseDays,
      categories: analysis.current.categories,
    },
    previousComparablePeriod: {
      month: analysis.previous.month,
      daysCompared: analysis.previous.daysCompared,
      hasExpenseData: analysis.previous.hasData,
      expense: analysis.previous.expense,
      categories: analysis.previous.categories,
    },
    monthlyHistory: analysis.monthData.map(({ month, income, expense, categories }) => ({
      month,
      income,
      expense,
      categories,
    })),
    calculatedMetrics: {
      expenseChangeAmount: analysis.comparison.changeAmount,
      expenseChangePercent: analysis.comparison.changePercent,
      incomeCommitmentPercent: analysis.commitmentPercent,
      estimatedMonthEndExpense: analysis.forecast,
      forecastAvailable: analysis.forecastAvailable,
    },
    dataIsLimited: analysis.lowData,
  };
}

function addListItems(container, items, emptyText) {
  container.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("p");
    empty.className = "analysis-muted";
    empty.textContent = emptyText;
    container.append(empty);
    return;
  }
  items.forEach((text) => {
    const item = document.createElement("li");
    item.textContent = text;
    container.append(item);
  });
}

function renderCategoryRanking(categories, container) {
  container.replaceChildren();
  if (!categories.length) {
    const empty = document.createElement("p");
    empty.className = "analysis-muted";
    empty.textContent = "Ainda não há despesas registradas neste mês.";
    container.append(empty);
    return;
  }

  const maximum = categories[0].amount;
  categories.forEach(({ category, amount }) => {
    const row = document.createElement("div");
    row.className = "analysis-category-row";
    const heading = document.createElement("div");
    heading.className = "analysis-category-heading";
    const name = document.createElement("span");
    name.textContent = category;
    const value = document.createElement("strong");
    value.textContent = formatCurrency(amount);
    heading.append(name, value);

    const track = document.createElement("progress");
    track.className = "analysis-progress-track";
    track.max = maximum;
    track.value = amount;
    track.setAttribute("aria-label", `${category}: ${formatCurrency(amount)}`);
    row.append(heading, track);
    container.append(row);
  });
}

function renderLocalInsights(analysis, container) {
  const insights = [];
  if (analysis.lowData) {
    insights.push("Há poucos registros nos últimos seis meses. As comparações e tendências podem não representar todos os seus gastos.");
  }

  if (!analysis.previous.hasData) {
    insights.push("Ainda não há despesas registradas no período comparável do mês anterior.");
  } else if (analysis.comparison.direction === "increase") {
    insights.push(`As despesas subiram ${formatCurrency(analysis.comparison.changeAmount)} (${analysis.comparison.changePercent}%) em relação ao mesmo período do mês anterior.`);
  } else if (analysis.comparison.direction === "decrease") {
    insights.push(`As despesas caíram ${formatCurrency(Math.abs(analysis.comparison.changeAmount))} (${Math.abs(analysis.comparison.changePercent)}%) em relação ao mesmo período do mês anterior.`);
  } else {
    insights.push("As despesas estão no mesmo nível do período comparável do mês anterior.");
  }

  if (analysis.opportunities.length) {
    const opportunity = analysis.opportunities[0];
    insights.push(`${opportunity.category} aumentou ${formatCurrency(opportunity.increase)} (${opportunity.percent}%) e pode ser uma categoria para revisar.`);
  } else if (analysis.current.categories.length) {
    insights.push(`${analysis.current.categories[0].category} é a categoria com maior despesa registrada neste mês.`);
  }
  addListItems(container, insights, "Os cálculos aparecerão após registrar despesas.");
}

function renderLocalAlerts(analysis, container) {
  const alerts = [];
  if (
    analysis.previous.hasData &&
    analysis.comparison.changePercent !== null &&
    Math.abs(analysis.comparison.changePercent) >= 20 &&
    Math.abs(analysis.comparison.changeAmount) >= 100
  ) {
    const direction = analysis.comparison.direction === "increase" ? "aumentaram" : "diminuíram";
    alerts.push(
      `As despesas ${direction} ${Math.abs(analysis.comparison.changePercent)}% ` +
      `(${formatCurrency(Math.abs(analysis.comparison.changeAmount))}) em relação ao período comparável.`,
    );
  }

  const categoryChange = analysis.opportunities.find(
    (opportunity) => opportunity.percent >= 25 && opportunity.increase >= 100,
  );
  if (categoryChange) {
    alerts.push(
      `${categoryChange.category} aumentou ${categoryChange.percent}% ` +
      `(${formatCurrency(categoryChange.increase)}) frente ao período equivalente do mês anterior.`,
    );
  }

  addListItems(
    container,
    alerts,
    "Nenhuma mudança atingiu os limites de alerta (20% e R$ 100 no total; 25% e R$ 100 por categoria).",
  );
}

function renderAiInsights(result, state = "ready") {
  const emptyMessages = {
    pending: "Aguardando resposta da IA.",
    unavailable: "Indisponível até a análise da IA ser concluída.",
    empty: "Cadastre transações para gerar sugestões.",
    ready: "Nenhuma observação foi retornada para estes dados.",
  };
  const emptyText = emptyMessages[state];
  addListItems(document.querySelector("#ai-insights"), result.insights, emptyText);
  addListItems(document.querySelector("#ai-savings"), result.savingsIdeas, emptyText);
  addListItems(document.querySelector("#ai-alerts"), result.alerts, emptyText);
}

export function renderFinancialAnalysis(transactions) {
  const analysis = analyzeTransactions(transactions);
  document.querySelector("#analysis-current-expense").textContent = formatCurrency(analysis.current.expense);
  document.querySelector("#analysis-commitment").textContent = analysis.commitmentPercent === null
    ? "Sem renda registrada"
    : `${analysis.commitmentPercent}%`;
  document.querySelector("#analysis-forecast").textContent = analysis.forecastAvailable
    ? formatCurrency(analysis.forecast)
    : "Dados insuficientes";
  document.querySelector("#analysis-forecast-note").textContent = analysis.forecastAvailable
    ? "Estimativa linear, não é uma certeza"
    : "Exige ao menos 5 despesas em 3 dias distintos no mês";
  document.querySelector("#analysis-comparison").textContent = analysis.previous.hasData
    ? `${analysis.comparison.direction === "increase" ? "Aumento" : analysis.comparison.direction === "decrease" ? "Redução" : "Sem variação"} de ${formatCurrency(Math.abs(analysis.comparison.changeAmount))}${analysis.comparison.changePercent === null ? "" : ` (${Math.abs(analysis.comparison.changePercent)}%)`} contra ${analysis.previous.label} até o mesmo dia.`
    : `Não há despesas registradas em ${analysis.previous.label} para uma comparação confiável.`;
  document.querySelector("#analysis-confidence").textContent = analysis.lowData
    ? "Poucos dados: as tendências devem ser interpretadas com cautela."
    : "Resumo baseado somente nas transações registradas.";
  document.querySelector("#analysis-last-run").textContent = DATE_TIME_FORMATTER.format(new Date(analysis.analyzedAt));
  renderCategoryRanking(analysis.current.categories, document.querySelector("#analysis-category-ranking"));
  renderLocalInsights(analysis, document.querySelector("#analysis-facts"));
  renderLocalAlerts(analysis, document.querySelector("#analysis-alerts"));
  renderExpenseAnalysisCharts(
    analysis,
    document.querySelector("#analysis-category-chart"),
    document.querySelector("#analysis-comparison-chart"),
  );
  return { analysis, payload: buildAiPayload(analysis) };
}

export async function requestAiAnalysis(payload) {
  const csrfCookie = document.cookie
    .split("; ")
    .find((entry) => entry.startsWith("fintrack_csrf="));
  if (!csrfCookie) {
    throw new Error("A proteção da sessão expirou. Atualize a página e tente novamente.");
  }
  const response = await fetch("/api/financial-analysis", {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": decodeURIComponent(csrfCookie.slice("fintrack_csrf=".length)),
    },
    body: JSON.stringify(payload),
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.error || `A análise por IA falhou (HTTP ${response.status}).`);
  }
  if (
    !result ||
    !["insights", "savingsIdeas", "alerts"].every((key) =>
      Array.isArray(result[key]) && result[key].every((item) => typeof item === "string")
    )
  ) {
    throw new Error("O backend retornou um formato de análise inválido.");
  }
  return result;
}

export function setAiAnalysisState(state, message = "") {
  const status = document.querySelector("#analysis-ai-status");
  status.textContent = message;
  status.dataset.state = state;
}

export { DATE_TIME_FORMATTER, renderAiInsights };
