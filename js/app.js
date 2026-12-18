import {
  addGoal,
  addTransaction,
  clearUserCollection,
  deleteGoal,
  deleteTransaction,
  getLegacyFinancialData,
  loadGoals,
  loadTransactions,
  TRANSACTION_CATEGORIES,
  updateTransaction,
} from "./storage.js";
import {
  calculateTotals,
  formatCurrency,
  renderTransactions,
} from "./transactions.js";
import { renderMonthlyChart, renderReportCharts } from "./charts.js";
import {
  renderAiInsights,
  renderFinancialAnalysis,
  requestAiAnalysis,
  setAiAnalysisState,
} from "./analysis.js";
import { ensureServerSession, logout } from "./auth.js";
import { getFirebaseAuth, initializeFirebase } from "./firebase-client.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";

const ROUTES = {
  dashboard: { title: "Dashboard", eyebrow: "VISÃO GERAL" },
  transactions: { title: "Transações", eyebrow: "MOVIMENTAÇÕES" },
  reports: { title: "Relatórios", eyebrow: "ACOMPANHAMENTO" },
  analysis: { title: "Análise Inteligente", eyebrow: "ANÁLISE FINANCEIRA" },
  goals: { title: "Metas", eyebrow: "PLANEJAMENTO" },
  accounts: { title: "Contas e importações", eyebrow: "EXTRATOS E CONTAS" },
  settings: { title: "Configurações", eyebrow: "PREFERÊNCIAS" },
};

const transactionList = document.querySelector("#transaction-list");
const transactionEmpty = document.querySelector("#transaction-empty");
const dashboardRecentList = document.querySelector("#dashboard-recent-list");
const dashboardRecentEmpty = document.querySelector("#dashboard-recent-empty");
const chartCanvas = document.querySelector("#monthly-chart");
const chartEmpty = document.querySelector("#chart-empty");
const transactionDialog = document.querySelector("#transaction-dialog");
const transactionForm = document.querySelector("#transaction-form");
const formError = document.querySelector("#form-error");
const filterType = document.querySelector("#filter-type");
const filterCategory = document.querySelector("#filter-category");
const filterFrom = document.querySelector("#filter-from");
const filterTo = document.querySelector("#filter-to");
const filterSearch = document.querySelector("#filter-search");
const filterEmpty = document.querySelector("#filter-empty");
const categoryField = transactionForm.elements.category;
const goalForm = document.querySelector("#goal-form");
const goalError = document.querySelector("#goal-error");
const goalsList = document.querySelector("#goals-list");
const goalEmpty = document.querySelector("#goal-empty");
const mobileMoreButton = document.querySelector("#mobile-more-button");
const mobileMoreMenu = document.querySelector("#mobile-more-menu");
const statementFile = document.querySelector("#statement-file");
const statementDropzone = document.querySelector("#statement-dropzone");
const importReview = document.querySelector("#import-review");
const importRowsElement = document.querySelector("#import-preview-rows");
const importAccountSelect = document.querySelector("#import-account");
const importStatus = document.querySelector("#import-status");
const importError = document.querySelector("#import-error");
const importReadiness = document.querySelector("#import-readiness");
const confirmImportButton = document.querySelector("#confirm-import");
const importCounts = document.querySelector("#import-counts");
const csvMapping = document.querySelector("#csv-mapping");

let transactions = [];
let goals = [];
let accounts = [];
let imports = [];
let customCategories = [];
let selectedStatementFile = null;
let stagedImport = null;
let importRows = [];
let userId = null;
let editingTransactionId = null;
let analysisRequestId = 0;

function getCsrfToken() {
  const cookie = document.cookie
    .split("; ")
    .find((entry) => entry.startsWith("fintrack_csrf="));
  if (!cookie) throw new Error("A proteção da sessão expirou. Atualize a página.");
  return decodeURIComponent(cookie.slice("fintrack_csrf=".length));
}

async function importApi(path, body) {
  const options = {
    credentials: "same-origin",
    cache: "no-store",
  };
  if (body !== undefined) {
    options.method = "POST";
    options.headers = {
      "Content-Type": "application/json",
      "X-CSRF-Token": getCsrfToken(),
    };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(result.error || `A operação falhou (HTTP ${response.status}).`);
  }
  return result;
}

function installCustomCategories(categories) {
  customCategories = categories;
  for (const type of ["income", "expense"]) {
    const names = categories
      .filter((category) => category.type === type)
      .map((category) => category.name);
    TRANSACTION_CATEGORIES[type] = [
      ...new Set([...TRANSACTION_CATEGORIES[type], ...names]),
    ];
  }
  populateCategoryFilter();
}

function showStorageWarning(message) {
  const warning = document.querySelector("#storage-warning");
  warning.textContent = message;
  warning.hidden = false;
}

function renderSummary() {
  const totals = calculateTotals(transactions);
  const hasTransactions = transactions.length > 0;
  document.querySelector("#balance-value").textContent = hasTransactions ? formatCurrency(totals.income - totals.expense) : "—";
  document.querySelector("#income-value").textContent = hasTransactions ? formatCurrency(totals.income) : "—";
  document.querySelector("#expense-value").textContent = hasTransactions ? formatCurrency(totals.expense) : "—";
  document.querySelector("#balance-note").textContent = hasTransactions
    ? "Com base nas transações registradas"
    : "Adicione uma transação para começar";
}

function populateTransactionCategories(type, selectedCategory = "") {
  categoryField.replaceChildren();
  TRANSACTION_CATEGORIES[type].forEach((category) => {
    const option = document.createElement("option");
    option.value = category;
    option.textContent = category;
    categoryField.append(option);
  });
  if (TRANSACTION_CATEGORIES[type].includes(selectedCategory)) {
    categoryField.value = selectedCategory;
  }
}

function populateCategoryFilter() {
  const previousValue = filterCategory.value;
  filterCategory.replaceChildren();
  const allOption = document.createElement("option");
  allOption.value = "all";
  allOption.textContent = "Todas as categorias";
  filterCategory.append(allOption);

  const types = filterType.value === "all" ? ["income", "expense"] : [filterType.value];
  types.forEach((type) => {
    const group = document.createElement("optgroup");
    group.label = type === "income" ? "Receitas" : "Despesas";
    TRANSACTION_CATEGORIES[type].forEach((category) => {
      const option = document.createElement("option");
      option.value = `${type}:${category}`;
      option.textContent = category;
      group.append(option);
    });
    filterCategory.append(group);
  });
  if ([...filterCategory.options].some((option) => option.value === previousValue)) {
    filterCategory.value = previousValue;
  }
}

function getFilteredTransactions() {
  const selectedType = filterType.value;
  const selectedCategory = filterCategory.value;
  const search = filterSearch.value.trim().toLocaleLowerCase("pt-BR");
  return transactions.filter((transaction) => {
    if (selectedType !== "all" && transaction.type !== selectedType) return false;
    if (selectedCategory !== "all") {
      const [categoryType, category] = selectedCategory.split(":");
      if (transaction.type !== categoryType || transaction.category !== category) return false;
    }
    if (filterFrom.value && transaction.date < filterFrom.value) return false;
    if (filterTo.value && transaction.date > filterTo.value) return false;
    return !search || transaction.description.toLocaleLowerCase("pt-BR").includes(search);
  });
}

function renderHistory() {
  const filteredTransactions = getFilteredTransactions();
  renderTransactions(filteredTransactions, transactionList);
  transactionEmpty.classList.toggle("is-hidden", transactions.length > 0);
  filterEmpty.classList.toggle(
    "is-hidden",
    transactions.length === 0 || filteredTransactions.length > 0,
  );
}

function renderDashboardHistory() {
  renderTransactions(transactions, dashboardRecentList, { limit: 5, actions: false });
  dashboardRecentEmpty.classList.toggle("is-hidden", transactions.length > 0);
}

function renderSettings() {
  document.querySelector("#settings-transaction-count").textContent = String(transactions.length);
  document.querySelector("#settings-goal-count").textContent = String(goals.length);
  const legacyExportButton = document.querySelector("#export-legacy-data-button");
  try {
    const legacyData = getLegacyFinancialData();
    legacyExportButton.hidden = !legacyData.transactions.length && !legacyData.goals.length;
  } catch (error) {
    console.error("Não foi possível validar os registros financeiros antigos.", error);
    legacyExportButton.hidden = false;
  }
}

function renderGoals() {
  const balance = calculateTotals(transactions);
  const availableBalance = Math.max(0, balance.income - balance.expense);
  document.querySelector("#goal-balance-note").textContent =
    `Saldo líquido registrado: ${formatCurrency(availableBalance)}.`;
  goalsList.replaceChildren();
  goals.forEach((goal) => {
    const card = document.createElement("article");
    card.className = "goal-card";
    const heading = document.createElement("div");
    heading.className = "goal-card-heading";
    const titleWrap = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = goal.name;
    titleWrap.append(title);
    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "transaction-action is-delete goal-delete";
    deleteButton.dataset.deleteGoal = goal.id;
    deleteButton.setAttribute("aria-label", `Excluir a meta ${goal.name}`);
    deleteButton.title = "Excluir meta";
    deleteButton.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M6 7l1 14h10l1-14M9 7V4h6v3" /></svg>';
    heading.append(titleWrap, deleteButton);
    const amounts = document.createElement("div");
    amounts.className = "goal-amounts";
    const currentAmount = document.createElement("span");
    currentAmount.textContent = `Acumulado: ${formatCurrency(availableBalance)}`;
    const targetAmount = document.createElement("strong");
    targetAmount.textContent = formatCurrency(goal.targetAmount);
    amounts.append(currentAmount, targetAmount);
    const progress = document.createElement("progress");
    progress.className = "goal-progress";
    progress.max = goal.targetAmount;
    progress.value = Math.min(availableBalance, goal.targetAmount);
    progress.setAttribute("aria-label", `Progresso da meta ${goal.name}`);
    const percentage = document.createElement("p");
    percentage.className = "goal-progress-label";
    percentage.textContent = `${Math.min(100, Math.floor((availableBalance / goal.targetAmount) * 100))}% concluído`;
    card.append(heading, amounts, progress, percentage);
    goalsList.append(card);
  });
  goalEmpty.classList.toggle("is-hidden", goals.length > 0);
}

function formatImportDate(date) {
  const [year, month, day] = date.split("-").map(Number);
  return new Intl.DateTimeFormat("pt-BR").format(new Date(year, month - 1, day));
}

function formatFileSize(bytes) {
  return `${(bytes / 1024).toLocaleString("pt-BR", { maximumFractionDigits: 1 })} KB`;
}

function renderAccountOptions() {
  importAccountSelect.replaceChildren(new Option("Selecione uma conta", ""));
  accounts.forEach((account) => {
    importAccountSelect.add(new Option(`${account.name} · ${account.institution}`, account.id));
  });
  renderAccountList();
}

function renderAccountList() {
  const list = document.querySelector("#account-list");
  list.replaceChildren();
  if (!accounts.length) {
    const empty = document.createElement("p");
    empty.className = "import-muted";
    empty.textContent = "Cadastre uma conta para associar os extratos.";
    list.append(empty);
    return;
  }
  accounts.forEach((account) => {
    const item = document.createElement("div");
    item.className = "account-list-item";
    const name = document.createElement("strong");
    name.textContent = account.name;
    const details = document.createElement("span");
    details.textContent = `${account.institution} · ${account.type}${account.identifier ? ` · ${account.identifier}` : ""}`;
    item.append(name, details);
    list.append(item);
  });
}

function renderCustomCategoryList() {
  const list = document.querySelector("#custom-category-list");
  list.replaceChildren();
  customCategories.forEach((category) => {
    const item = document.createElement("span");
    item.className = "custom-category-chip";
    item.textContent = `${category.name} · ${category.type === "income" ? "Receita" : "Despesa"}`;
    list.append(item);
  });
  if (!customCategories.length) {
    const empty = document.createElement("p");
    empty.className = "import-muted";
    empty.textContent = "Nenhuma categoria personalizada.";
    list.append(empty);
  }
}

function importCategoryOptions(type, selected = "") {
  const select = document.createElement("select");
  select.dataset.importField = "category";
  select.setAttribute("aria-label", "Categoria");
  select.add(new Option("Selecione uma categoria", ""));
  TRANSACTION_CATEGORIES[type].forEach((category) => select.add(new Option(category, category)));
  select.value = selected;
  return select;
}

function renderImportRows() {
  importRowsElement.replaceChildren();
  importRows.forEach((row, index) => {
    const tr = document.createElement("tr");
    tr.dataset.importIndex = String(index);

    const dateCell = document.createElement("td");
    const dateInput = document.createElement("input");
    dateInput.type = "date";
    dateInput.value = row.date;
    dateInput.dataset.importField = "date";
    dateInput.setAttribute("aria-label", `Data da transação ${index + 1}`);
    dateCell.append(dateInput);

    const descriptionCell = document.createElement("td");
    const descriptionInput = document.createElement("input");
    descriptionInput.type = "text";
    descriptionInput.maxLength = 160;
    descriptionInput.value = row.description;
    descriptionInput.dataset.importField = "description";
    descriptionInput.setAttribute("aria-label", `Descrição da transação ${index + 1}`);
    descriptionCell.append(descriptionInput);

    const amountCell = document.createElement("td");
    const amountInput = document.createElement("input");
    amountInput.type = "number";
    amountInput.min = "0.01";
    amountInput.step = "0.01";
    amountInput.value = String(row.amount);
    amountInput.dataset.importField = "amount";
    amountInput.setAttribute("aria-label", `Valor da transação ${index + 1}`);
    amountCell.append(amountInput);

    const typeCell = document.createElement("td");
    const typeSelect = document.createElement("select");
    typeSelect.dataset.importField = "type";
    typeSelect.setAttribute("aria-label", `Tipo da transação ${index + 1}`);
    typeSelect.add(new Option("Despesa", "expense"));
    typeSelect.add(new Option("Receita", "income"));
    typeSelect.value = row.type;
    typeCell.append(typeSelect);

    const categoryCell = document.createElement("td");
    const categorySelect = importCategoryOptions(row.type, row.category);
    const hasCategory = TRANSACTION_CATEGORIES[row.type]?.includes(row.category) ?? false;
    categorySelect.setAttribute("aria-invalid", String(Boolean(row.category && !hasCategory)));
    categoryCell.append(categorySelect);
    const statusCell = document.createElement("td");
    statusCell.className = "import-row-status";
    statusCell.textContent = row.duplicate
      ? "Duplicada"
      : !row.category ? "Usará Outros" : "A adicionar";
    statusCell.classList.toggle("is-duplicate", row.duplicate);
    statusCell.classList.toggle("is-new", !row.duplicate);
    statusCell.classList.toggle("is-uncategorized", !row.category);
    tr.append(dateCell, descriptionCell, amountCell, typeCell, categoryCell, statusCell);
    importRowsElement.append(tr);
  });
  updateImportCounts();
  updateImportCanConfirm();
}

function updateImportCounts(duplicateCount = importRows.filter((row) => row.duplicate).length) {
  importCounts.textContent = `${importRows.length} encontradas · ${importRows.length - duplicateCount} para adicionar · ${duplicateCount} duplicadas`;
}

function getImportBlockReason() {
  if (!stagedImport) return "Selecione um arquivo válido para iniciar a importação.";
  if (!importAccountSelect.value) return "Selecione a conta de destino.";
  if (!importRows.length) return "O arquivo não contém transações para importar.";
  for (const [index, row] of importRows.entries()) {
    const parsedDate = new Date(`${row.date}T00:00:00.000Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
      Number.isNaN(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== row.date
    ) {
      return `Informe uma data válida na transação ${index + 1}.`;
    }
    if (!row.description?.trim() || row.description.trim().length > 160) {
      return `Revise a descrição da transação ${index + 1} (máximo de 160 caracteres).`;
    }
    if (!Number.isFinite(Number(row.amount)) || Number(row.amount) <= 0) {
      return `Informe um valor maior que zero na transação ${index + 1}.`;
    }
  }
  return "";
}

function updateImportCanConfirm() {
  const reason = getImportBlockReason();
  confirmImportButton.disabled = Boolean(reason);
  importReadiness.textContent = reason || "Tudo pronto. Confirme para salvar as transações revisadas.";
}

function getReviewedImportRows() {
  return importRows.map((row) => ({
    date: row.date,
    description: row.description,
    amount: Number(row.amount),
    type: row.type,
    category: row.category || "Outros",
  }));
}

async function refreshImportDuplicateStatus() {
  if (!stagedImport?.previewToken || !importAccountSelect.value) {
    importRows = importRows.map((row) => ({ ...row, duplicate: false }));
    renderImportRows();
    return;
  }
  try {
    const result = await importApi("/api/import/check", {
      previewToken: stagedImport.previewToken,
      accountId: importAccountSelect.value,
      rows: getReviewedImportRows(),
    });
    result.duplicates.forEach((duplicate, index) => {
      if (importRows[index]) importRows[index].duplicate = duplicate;
    });
    renderImportRows();
    updateImportCounts(result.duplicateCount);
  } catch (error) {
    importStatus.textContent = error.message;
    importRows = importRows.map((row) => ({ ...row, duplicate: false }));
    renderImportRows();
  }
}

function showImportProgress(message) {
  importStatus.replaceChildren();
  const label = document.createElement("span");
  label.textContent = message;
  const progress = document.createElement("progress");
  progress.className = "import-progress";
  progress.removeAttribute("value");
  progress.setAttribute("aria-label", "Processando arquivo");
  importStatus.append(label, progress);
}

async function encodeFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function populateCsvMapping(headers, suggestedMapping = {}) {
  const mappingFields = [
    ["date", "#map-date", true],
    ["description", "#map-description", true],
    ["amount", "#map-amount", true],
    ["type", "#map-type", false],
  ];
  mappingFields.forEach(([field, selector, required]) => {
    const select = document.querySelector(selector);
    const optional = field === "type" ? select.options[0] : null;
    select.replaceChildren();
    if (optional) select.append(optional);
    headers.forEach((header, index) => select.add(new Option(header, String(index))));
    select.required = required;
    if (Number.isInteger(suggestedMapping[field])) select.value = String(suggestedMapping[field]);
  });
  csvMapping.hidden = false;
}

async function requestStatementPreview(file, columnMapping) {
  if (file.size > 5 * 1024 * 1024) throw new Error("O arquivo excede o limite de 5 MB.");
  showImportProgress("Lendo e validando o arquivo…");
  const result = await importApi("/api/import/preview", {
    fileName: file.name,
    content: await encodeFile(file),
    ...(columnMapping ? { columnMapping } : {}),
  });
  if (result.needsMapping) {
    selectedStatementFile = file;
    populateCsvMapping(result.headers, result.suggestedMapping);
    importStatus.textContent = `${result.rowCount} linhas detectadas. Associe as colunas para continuar.`;
    return;
  }
  stagedImport = result;
  importRows = result.transactions.map((row) => ({ ...row }));
  document.querySelector("#import-file-name").textContent = result.fileName;
  const balanceNote = Number.isFinite(result.balance)
    ? ` · Saldo informado: ${formatCurrency(result.balance)}${result.balanceDate ? ` em ${formatImportDate(result.balanceDate)}` : ""}`
    : "";
  document.querySelector("#import-file-meta").textContent =
    `${result.format} · ${formatFileSize(result.fileSize)} · ${result.transactionCount} transações · ${formatImportDate(result.period.from)} a ${formatImportDate(result.period.to)}${balanceNote}`;
  csvMapping.hidden = true;
  importReview.hidden = false;
  importStatus.textContent = "Revise os dados, categorias e possíveis duplicidades antes de confirmar.";
  renderImportRows();
  await refreshImportDuplicateStatus();
}

async function loadImportPage() {
  importStatus.textContent = "Carregando contas e histórico…";
  try {
    const [accountResult, historyResult, categoryResult] = await Promise.all([
      importApi("/api/import/accounts"),
      importApi("/api/import/history"),
      importApi("/api/import/categories"),
    ]);
    accounts = accountResult.accounts;
    imports = historyResult.imports;
    installCustomCategories(categoryResult.categories);
    renderAccountOptions();
    renderImportHistory();
    renderCustomCategoryList();
    importStatus.textContent = accounts.length
      ? "Selecione um extrato para iniciar a importação."
      : "Cadastre uma conta para poder importar um extrato.";
    if (stagedImport) {
      importReview.hidden = false;
      renderImportRows();
      await refreshImportDuplicateStatus();
    }
  } catch (error) {
    importStatus.textContent = `Não foi possível carregar contas e importações: ${error.message}`;
  }
}

function renderImportHistory() {
  const list = document.querySelector("#import-history-list");
  const empty = document.querySelector("#import-history-empty");
  list.replaceChildren();
  imports.forEach((record) => {
    const details = document.createElement("details");
    details.className = "import-history-item";
    const summary = document.createElement("summary");
    const title = document.createElement("strong");
    title.textContent = record.fileName;
    const counts = document.createElement("span");
    counts.textContent = `${record.importedCount} adicionadas · ${record.duplicateCount} duplicadas`;
    summary.append(title, counts);
    const metadata = document.createElement("p");
    const account = accounts.find((item) => item.id === record.accountId);
    metadata.textContent = `${record.format} · ${account?.name || record.accountName || "Conta removida"} · ${record.importedAt ? new Date(record.importedAt).toLocaleString("pt-BR") : "Data indisponível"} · ${record.status === "undone" ? "Desfeita" : record.status}`;
    details.append(summary, metadata);
    if (record.status !== "undone" && record.importedCount > 0) {
      const undoButton = document.createElement("button");
      undoButton.type = "button";
      undoButton.className = "button button-secondary import-undo-button";
      undoButton.dataset.undoImport = record.id;
      undoButton.textContent = "Desfazer esta importação";
      details.append(undoButton);
    }
    list.append(details);
  });
  empty.hidden = imports.length > 0;
}

async function refreshAiAnalysis(payload) {
  const requestId = ++analysisRequestId;
  if (!transactions.length) {
    renderAiInsights({ insights: [], savingsIdeas: [], alerts: [] }, "empty");
    setAiAnalysisState("ready", "Adicione transações para habilitar a análise da IA.");
    return;
  }

  renderAiInsights({ insights: [], savingsIdeas: [], alerts: [] }, "pending");
  setAiAnalysisState("loading", "Gerando sugestões com dados agregados…");
  try {
    const result = await requestAiAnalysis(payload);
    if (requestId !== analysisRequestId) return;
    renderAiInsights(result);
    setAiAnalysisState("ready", "Análise da IA concluída.");
  } catch (error) {
    if (requestId !== analysisRequestId) return;
    console.error("Não foi possível gerar insights com IA.", error);
    renderAiInsights({ insights: [], savingsIdeas: [], alerts: [] }, "unavailable");
    setAiAnalysisState("error", `${error.message} Os cálculos locais continuam disponíveis.`);
  }
}

function renderCurrentPage(route) {
  if (route === "dashboard") {
    renderSummary();
    renderDashboardHistory();
    renderMonthlyChart(transactions, chartCanvas, chartEmpty);
  } else if (route === "transactions") {
    renderHistory();
  } else if (route === "reports") {
    renderReportCharts(transactions);
  } else if (route === "analysis") {
    const { payload } = renderFinancialAnalysis(transactions);
    refreshAiAnalysis(payload);
  } else if (route === "goals") {
    renderGoals();
  } else if (route === "accounts") {
    loadImportPage();
  } else if (route === "settings") {
    renderSettings();
  }
}

function closeMobileMenu() {
  mobileMoreMenu.hidden = true;
  mobileMoreButton.setAttribute("aria-expanded", "false");
}

function renderRoute() {
  const requestedRoute = window.location.hash.replace(/^#\/?/, "");
  const route = Object.hasOwn(ROUTES, requestedRoute) ? requestedRoute : "dashboard";
  if (!requestedRoute || route !== requestedRoute) {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}#/dashboard`);
  }

  document.querySelectorAll(".app-page").forEach((page) => {
    page.hidden = page.dataset.route !== route;
  });
  document.querySelector("#page-title").textContent = ROUTES[route].title;
  document.querySelector("#page-eyebrow").textContent = ROUTES[route].eyebrow;
  document.querySelector("#header-add-button").hidden = route !== "dashboard";

  document.querySelectorAll("[data-page-link]").forEach((link) => {
    const isCurrent = link.dataset.pageLink === route;
    link.classList.toggle("is-active", isCurrent);
    if (isCurrent) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
  mobileMoreButton.classList.toggle("is-active", ["analysis", "goals", "accounts", "settings"].includes(route));
  closeMobileMenu();
  renderCurrentPage(route);
  window.scrollTo({ top: 0, behavior: "instant" });
}

function getLocalDateValue() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function openDialog() {
  editingTransactionId = null;
  transactionForm.reset();
  document.querySelector("#dialog-title").textContent = "Adicionar transação";
  document.querySelector("#dialog-eyebrow").textContent = "NOVA MOVIMENTAÇÃO";
  formError.textContent = "";
  formError.classList.remove("is-visible");
  populateTransactionCategories(transactionForm.elements.type.value);
  transactionForm.elements.date.value = getLocalDateValue();
  transactionDialog.showModal();
  transactionForm.elements.description.focus();
}

function openEditDialog(id) {
  const transaction = transactions.find((item) => item.id === id);
  if (!transaction) return;

  editingTransactionId = id;
  formError.textContent = "";
  formError.classList.remove("is-visible");
  document.querySelector("#dialog-title").textContent = "Editar transação";
  document.querySelector("#dialog-eyebrow").textContent = "EDITAR MOVIMENTAÇÃO";
  transactionForm.elements.description.value = transaction.description;
  transactionForm.elements.amount.value = transaction.amount;
  transactionForm.elements.type.value = transaction.type;
  populateTransactionCategories(transaction.type, transaction.category);
  transactionForm.elements.category.value = transaction.category;
  transactionForm.elements.date.value = transaction.date;
  transactionDialog.showModal();
  transactionForm.elements.description.focus();
}

function reportTransactionError(error, message) {
  console.error(message, error);
  showStorageWarning(`${message} Verifique sua conexão e suas permissões de acesso, depois tente novamente.`);
}

document.querySelectorAll("[data-open-transaction]").forEach((button) => {
  button.addEventListener("click", openDialog);
});
document.querySelectorAll("[data-close-dialog]").forEach((button) => {
  button.addEventListener("click", () => transactionDialog.close());
});
transactionDialog.addEventListener("click", (event) => {
  if (event.target === transactionDialog) transactionDialog.close();
});
transactionDialog.addEventListener("close", () => {
  editingTransactionId = null;
  transactionForm.reset();
});
transactionForm.elements.type.addEventListener("change", (event) => {
  populateTransactionCategories(event.target.value);
});

filterType.addEventListener("change", () => {
  populateCategoryFilter();
  renderHistory();
});
[filterCategory, filterFrom, filterTo, filterSearch].forEach((control) => {
  control.addEventListener(control === filterSearch ? "input" : "change", renderHistory);
});

transactionList.addEventListener("click", async (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.editTransaction) {
    openEditDialog(button.dataset.editTransaction);
    return;
  }

  const id = button.dataset.deleteTransaction;
  if (!id) return;
  const transaction = transactions.find((item) => item.id === id);
  if (!transaction || !window.confirm(`Excluir a transação "${transaction.description}"?`)) return;
  try {
    transactions = await deleteTransaction(userId, transactions, id);
    renderSummary();
    renderHistory();
    if (window.location.hash === "#/dashboard") renderDashboardHistory();
    renderSettings();
    renderGoals();
    if (window.location.hash === "#/reports") renderReportCharts(transactions);
    if (window.location.hash === "#/analysis") {
      const { payload } = renderFinancialAnalysis(transactions);
      refreshAiAnalysis(payload);
    }
  } catch (error) {
    reportTransactionError(error, "Não foi possível excluir a transação.");
  }
});

transactionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const formData = new FormData(transactionForm);
  const description = String(formData.get("description")).trim();
  const amount = Number(formData.get("amount"));
  const type = String(formData.get("type"));
  const category = String(formData.get("category"));
  const date = String(formData.get("date"));
  const parsedDate = new Date(`${date}T00:00:00`);
  if (
    !description ||
    !Number.isFinite(amount) ||
    amount <= 0 ||
    !["income", "expense"].includes(type) ||
    !TRANSACTION_CATEGORIES[type].includes(category) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== date
  ) {
    formError.textContent = "Confira os campos obrigatórios e informe um valor maior que zero.";
    formError.classList.add("is-visible");
    return;
  }

  try {
    const transaction = { description, amount, type, category, date };
    transactions = editingTransactionId
      ? await updateTransaction(userId, transactions, editingTransactionId, transaction)
      : await addTransaction(userId, transactions, transaction);
  } catch (error) {
    console.error("Não foi possível salvar a transação.", error);
    formError.textContent = "Não foi possível salvar no Firestore. Verifique sua conexão e tente novamente.";
    formError.classList.add("is-visible");
    return;
  }

  transactionForm.reset();
  transactionDialog.close();
  renderSummary();
  renderHistory();
  renderDashboardHistory();
  renderSettings();
  renderGoals();
  const activeRoute = window.location.hash.replace(/^#\/?/, "");
  if (activeRoute === "reports") renderReportCharts(transactions);
  if (activeRoute === "analysis") {
    const { payload } = renderFinancialAnalysis(transactions);
    refreshAiAnalysis(payload);
  }
});

goalForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  goalError.textContent = "";
  goalError.classList.remove("is-visible");
  const formData = new FormData(goalForm);
  const name = String(formData.get("name")).trim();
  const targetAmount = Number(formData.get("target"));
  if (!name || !Number.isFinite(targetAmount) || targetAmount <= 0) {
    goalError.textContent = "Informe um nome e um valor desejado maior que zero.";
    goalError.classList.add("is-visible");
    return;
  }
  try {
    goals = await addGoal(userId, goals, { name, targetAmount });
    goalForm.reset();
    renderGoals();
    renderSettings();
  } catch (error) {
    console.error("Não foi possível salvar a meta.", error);
    goalError.textContent = "Não foi possível salvar a meta. Verifique o armazenamento do navegador e tente novamente.";
    goalError.classList.add("is-visible");
  }
});

goalsList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-delete-goal]");
  if (!button) return;
  const goal = goals.find((item) => item.id === button.dataset.deleteGoal);
  if (!goal || !window.confirm(`Excluir a meta "${goal.name}"?`)) return;
  try {
    goals = await deleteGoal(userId, goals, goal.id);
    renderGoals();
    renderSettings();
  } catch (error) {
    console.error("Não foi possível excluir a meta.", error);
    showStorageWarning("Não foi possível excluir a meta. Verifique o armazenamento do navegador e tente novamente.");
  }
});

document.querySelector("#account-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    const formData = new FormData(form);
    const result = await importApi("/api/import/accounts", {
      name: String(formData.get("name")).trim(),
      institution: String(formData.get("institution")).trim(),
      type: String(formData.get("type")),
      identifier: String(formData.get("identifier")).trim(),
    });
    accounts = [...accounts, result.account];
    renderAccountOptions();
    importAccountSelect.value = result.account.id;
    form.reset();
    importStatus.textContent = `Conta "${result.account.name}" adicionada.`;
    updateImportCanConfirm();
    await refreshImportDuplicateStatus();
  } catch (error) {
    importStatus.textContent = error.message;
  } finally {
    submitButton.disabled = false;
  }
});

document.querySelector("#custom-category-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitButton = form.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    const formData = new FormData(form);
    const result = await importApi("/api/import/categories", {
      name: String(formData.get("name")).trim(),
      type: String(formData.get("type")),
    });
    installCustomCategories([...customCategories, result.category]);
    renderCustomCategoryList();
    form.reset();
    importStatus.textContent = `Categoria "${result.category.name}" adicionada.`;
    if (importRows.length) {
      renderImportRows();
      await refreshImportDuplicateStatus();
    }
  } catch (error) {
    importStatus.textContent = error.message;
  } finally {
    submitButton.disabled = false;
  }
});

statementFile.addEventListener("change", async () => {
  const file = statementFile.files?.[0];
  if (!file) return;
  stagedImport = null;
  importRows = [];
  selectedStatementFile = file;
  importReview.hidden = true;
  csvMapping.hidden = true;
  importError.textContent = "";
  importError.classList.remove("is-visible");
  try {
    await requestStatementPreview(file);
  } catch (error) {
    importStatus.textContent = error.message;
  }
});

statementDropzone.addEventListener("dragover", (event) => {
  event.preventDefault();
  statementDropzone.classList.add("is-dragging");
});
statementDropzone.addEventListener("dragleave", () => {
  statementDropzone.classList.remove("is-dragging");
});
statementDropzone.addEventListener("drop", async (event) => {
  event.preventDefault();
  statementDropzone.classList.remove("is-dragging");
  const file = event.dataTransfer.files?.[0];
  if (!file) return;
  selectedStatementFile = file;
  stagedImport = null;
  importRows = [];
  importReview.hidden = true;
  csvMapping.hidden = true;
  importError.textContent = "";
  importError.classList.remove("is-visible");
  try {
    await requestStatementPreview(file);
  } catch (error) {
    importStatus.textContent = error.message;
  }
});

document.querySelector("#apply-csv-mapping").addEventListener("click", async () => {
  if (!selectedStatementFile) return;
  const fieldMapping = {
    date: Number(document.querySelector("#map-date").value),
    description: Number(document.querySelector("#map-description").value),
    amount: Number(document.querySelector("#map-amount").value),
  };
  const typeValue = document.querySelector("#map-type").value;
  if (typeValue !== "") fieldMapping.type = Number(typeValue);
  try {
    await requestStatementPreview(selectedStatementFile, fieldMapping);
  } catch (error) {
    importStatus.textContent = error.message;
  }
});

importAccountSelect.addEventListener("change", () => {
  updateImportCanConfirm();
  refreshImportDuplicateStatus();
});
importRowsElement.addEventListener("change", async (event) => {
  const field = event.target.dataset.importField;
  const rowElement = event.target.closest("[data-import-index]");
  if (!field || !rowElement) return;
  const index = Number(rowElement.dataset.importIndex);
  const row = importRows[index];
  if (!row) return;
  if (field === "amount") row.amount = Number(event.target.value);
  else row[field] = event.target.value;
  if (field === "type") {
    row.category = "";
    renderImportRows();
  } else {
    updateImportCanConfirm();
  }
  await refreshImportDuplicateStatus();
});

document.querySelector("#cancel-import").addEventListener("click", () => {
  stagedImport = null;
  selectedStatementFile = null;
  importRows = [];
  statementFile.value = "";
  importReview.hidden = true;
  csvMapping.hidden = true;
  importError.textContent = "";
  importError.classList.remove("is-visible");
  importStatus.textContent = "Importação cancelada. Nenhuma transação foi salva.";
});

confirmImportButton.addEventListener("click", async () => {
  const blockReason = getImportBlockReason();
  if (blockReason) {
    importError.textContent = blockReason;
    importError.classList.add("is-visible");
    updateImportCanConfirm();
    return;
  }
  confirmImportButton.disabled = true;
  importError.textContent = "";
  importError.classList.remove("is-visible");
  showImportProgress("Confirmando a importação com segurança…");
  let result;
  try {
    result = await importApi("/api/import/commit", {
      previewToken: stagedImport.previewToken,
      accountId: importAccountSelect.value,
      rows: getReviewedImportRows(),
    });
  } catch (error) {
    importError.textContent = error.message;
    importError.classList.add("is-visible");
    importStatus.textContent = "A importação não foi confirmada. Os dados permanecem sem alterações.";
    updateImportCanConfirm();
    return;
  }

  stagedImport = null;
  selectedStatementFile = null;
  importRows = [];
  statementFile.value = "";
  importReview.hidden = true;
  showImportProgress("Atualizando o painel e o histórico…");
  try {
    const [updatedTransactions, historyResult] = await Promise.all([
      loadTransactions(userId),
      importApi("/api/import/history"),
    ]);
    transactions = updatedTransactions;
    imports = historyResult.imports;
    renderImportHistory();
    renderSummary();
    renderDashboardHistory();
    renderHistory();
    renderGoals();
    renderSettings();
    if (window.location.hash === "#/dashboard") {
      renderMonthlyChart(transactions, chartCanvas, chartEmpty);
    }
    if (window.location.hash === "#/reports") renderReportCharts(transactions);
    const message = `Importação concluída: ${result.importedCount} adicionadas e ${result.duplicateCount} duplicadas ignoradas.`;
    importStatus.textContent = message;
    if (window.location.hash === "#/analysis") {
      const { payload } = renderFinancialAnalysis(transactions);
      refreshAiAnalysis(payload);
    }
  } catch (error) {
    console.error("A importação foi salva, mas o painel não pôde ser atualizado.", error);
    importStatus.textContent =
      `Importação salva (${result.importedCount} adicionadas, ${result.duplicateCount} duplicadas), ` +
      "mas o painel não foi atualizado. Recarregue a página para sincronizar os dados.";
  }
});

document.querySelector("#import-history-list").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-undo-import]");
  if (!button) return;
  const record = imports.find((item) => item.id === button.dataset.undoImport);
  if (!record || !window.confirm(
    `Desfazer a importação "${record.fileName}"? Somente as transações criadas por essa importação serão excluídas.`,
  )) return;
  button.disabled = true;
  let result;
  try {
    result = await importApi("/api/import/undo", { importId: record.id });
  } catch (error) {
    button.disabled = false;
    importStatus.textContent = error.message;
    return;
  }
  try {
    const [updatedTransactions, historyResult] = await Promise.all([
      loadTransactions(userId),
      importApi("/api/import/history"),
    ]);
    transactions = updatedTransactions;
    imports = historyResult.imports;
    renderImportHistory();
    renderSummary();
    renderDashboardHistory();
    renderHistory();
    renderGoals();
    renderSettings();
    if (window.location.hash === "#/dashboard") {
      renderMonthlyChart(transactions, chartCanvas, chartEmpty);
    }
    if (window.location.hash === "#/reports") renderReportCharts(transactions);
    importStatus.textContent = `Importação desfeita: ${result.deletedCount} transações removidas.`;
  } catch (error) {
    console.error("A importação foi desfeita, mas o painel não pôde ser atualizado.", error);
    importStatus.textContent =
      `Importação desfeita (${result.deletedCount} transações removidas), ` +
      "mas o painel não foi atualizado. Recarregue a página para sincronizar os dados.";
  }
});

document.querySelector("#export-data-button").addEventListener("click", () => {
  const exportData = {
    exportedAt: new Date().toISOString(),
    transactions,
    goals,
  };
  const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const download = document.createElement("a");
  download.href = url;
  download.download = `fintrack-dados-conta-${getLocalDateValue()}.json`;
  document.body.append(download);
  download.click();
  download.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  document.querySelector("#settings-feedback").textContent = "Os dados atuais da sua conta foram exportados em um arquivo JSON.";
});

document.querySelector("#export-legacy-data-button").addEventListener("click", () => {
  try {
    const legacyData = getLegacyFinancialData();
    const blob = new Blob([JSON.stringify({
      exportedAt: new Date().toISOString(),
      ...legacyData,
    }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const download = document.createElement("a");
    download.href = url;
    download.download = `fintrack-registros-antigos-${getLocalDateValue()}.json`;
    document.body.append(download);
    download.click();
    download.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    document.querySelector("#settings-feedback").textContent =
      "Os registros antigos foram exportados. Eles continuam preservados neste navegador e não foram migrados.";
  } catch (error) {
    console.error("Não foi possível exportar os registros antigos.", error);
    document.querySelector("#settings-feedback").textContent =
      "Não foi possível ler os registros antigos. Nenhum dado foi alterado.";
  }
});

document.querySelector("#clear-data-button").addEventListener("click", async () => {
  if (!window.confirm("Excluir permanentemente todas as transações e metas desta conta? Esta ação não pode ser desfeita.")) return;
  try {
    await clearUserCollection(userId, "transactions");
    await clearUserCollection(userId, "goals");
    transactions = [];
    goals = [];
    document.querySelector("#settings-feedback").textContent =
      "Todas as transações e metas da conta foram excluídas. Registros antigos locais foram preservados.";
    renderSummary();
    renderHistory();
    renderDashboardHistory();
    renderGoals();
    renderSettings();
    if (window.location.hash === "#/reports") renderReportCharts(transactions);
    if (window.location.hash === "#/analysis") {
      const { payload } = renderFinancialAnalysis(transactions);
      refreshAiAnalysis(payload);
    }
  } catch (error) {
    console.error("Não foi possível excluir os dados da conta.", error);
    document.querySelector("#settings-feedback").textContent =
      "Não foi possível excluir todos os dados da conta. Verifique a conexão; nenhuma operação foi executada sobre os registros locais antigos.";
  }
});

document.querySelector("#logout-button").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await logout();
    window.location.replace("/auth.html#/login");
  } catch (error) {
    console.error("Não foi possível encerrar a sessão de forma segura.", error);
    showStorageWarning("Não foi possível encerrar a sessão. Verifique a conexão e tente novamente.");
    button.disabled = false;
  }
});

mobileMoreButton.addEventListener("click", () => {
  const isExpanded = mobileMoreButton.getAttribute("aria-expanded") === "true";
  mobileMoreMenu.hidden = isExpanded;
  mobileMoreButton.setAttribute("aria-expanded", String(!isExpanded));
});
document.addEventListener("click", (event) => {
  if (!event.target.closest(".mobile-more-wrap")) closeMobileMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeMobileMenu();
});
window.addEventListener("hashchange", renderRoute);

function waitForFirebaseUser(auth) {
  return new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    unsubscribe = onAuthStateChanged(
      auth,
      (user) => {
        unsubscribe();
        resolve(user);
      },
      (error) => {
        unsubscribe();
        reject(error);
      },
    );
  });
}

async function initializeApplication() {
  try {
    await initializeFirebase();
    const user = await waitForFirebaseUser(getFirebaseAuth());
    if (!user) {
      window.location.replace("/auth.html#/login");
      return;
    }

    const session = await ensureServerSession(user);
    if (session.uid !== user.uid) {
      throw new Error("A conta autenticada não corresponde à sessão do servidor.");
    }
    userId = user.uid;
    const categoriesResult = await importApi("/api/import/categories");
    installCustomCategories(categoriesResult.categories);
    [transactions, goals] = await Promise.all([
      loadTransactions(userId),
      loadGoals(userId),
    ]);

    const displayName = user.displayName || user.email || "Conta FinTrack";
    document.querySelector("#account-email").textContent = displayName;
    document.querySelector("#account-avatar").textContent = [...displayName][0].toLocaleUpperCase("pt-BR");
    populateTransactionCategories(transactionForm.elements.type.value);
    populateCategoryFilter();
    document.querySelector("#auth-guard-loading").hidden = true;
    document.querySelector("#app-main").hidden = false;
    renderRoute();
  } catch (error) {
    console.error("Não foi possível iniciar a sessão protegida do FinTrack.", error);
    const loading = document.querySelector("#auth-guard-loading");
    loading.replaceChildren();
    const message = document.createElement("p");
    message.textContent = error.message || "Não foi possível verificar sua sessão. Entre novamente.";
    const loginLink = document.createElement("a");
    loginLink.className = "auth-link";
    loginLink.href = "/auth.html#/login";
    loginLink.textContent = "Ir para o login";
    const signOutButton = document.createElement("button");
    signOutButton.className = "button button-secondary";
    signOutButton.type = "button";
    signOutButton.textContent = "Encerrar sessão";
    signOutButton.addEventListener("click", async () => {
      signOutButton.disabled = true;
      try {
        await logout();
        window.location.replace("/auth.html#/login");
      } catch (logoutError) {
        console.error("Não foi possível encerrar a sessão.", logoutError);
        signOutButton.disabled = false;
        message.textContent = "Não foi possível encerrar a sessão. Verifique a conexão e tente novamente.";
      }
    });
    loading.append(message, loginLink, signOutButton);
  }
}

initializeApplication();
