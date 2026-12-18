const monthFormatter = new Intl.DateTimeFormat("pt-BR", { month: "short" });

function getLastSixMonths() {
  const now = new Date();
  return Array.from({ length: 6 }, (_, index) => {
    const date = new Date(now.getFullYear(), now.getMonth() - 5 + index, 1);
    return { year: date.getFullYear(), month: date.getMonth(), label: monthFormatter.format(date).replace(".", "") };
  });
}

export function renderMonthlyChart(transactions, canvas, emptyMessage) {
  const months = getLastSixMonths();
  const totals = months.map(() => ({ income: 0, expense: 0 }));
  transactions.forEach((transaction) => {
    const [year, month] = transaction.date.split("-").map(Number);
    const monthIndex = months.findIndex((entry) => entry.year === year && entry.month === month - 1);
    if (monthIndex !== -1) totals[monthIndex][transaction.type] += transaction.amount;
  });
  const hasRecentTransactions = transactions.some((transaction) => {
    const [year, month] = transaction.date.split("-").map(Number);
    return months.some((entry) => entry.year === year && entry.month === month - 1);
  });
  emptyMessage.classList.toggle("is-hidden", hasRecentTransactions);

  if (canvas.chartInstance) canvas.chartInstance.destroy();
  canvas.chartInstance = new Chart(canvas, {
    type: "bar",
    data: {
      labels: months.map((month) => month.label),
      datasets: [
        { label: "Receitas", data: totals.map((month) => month.income), backgroundColor: "#20c997", borderRadius: 4, maxBarThickness: 19 },
        { label: "Despesas", data: totals.map((month) => month.expense), backgroundColor: "#ef4444", borderRadius: 4, maxBarThickness: 19 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { intersect: false, mode: "index" },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "#101820",
          padding: 10,
          titleFont: { family: "DM Sans" },
          bodyFont: { family: "DM Sans" },
          callbacks: {
            label(context) {
              return `${context.dataset.label}: ${new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(context.raw)}`;
            },
          },
        },
      },
      scales: {
        x: { grid: { display: false }, border: { display: false }, ticks: { color: "#81919c", font: { family: "DM Sans", size: 10 } } },
        y: {
          beginAtZero: true,
          grid: { color: "rgba(148, 163, 184, .09)" },
          border: { display: false, dash: [4, 4] },
          ticks: {
            color: "#81919c",
            font: { family: "DM Sans", size: 9 },
            maxTicksLimit: 5,
            callback(value) {
              return new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 }).format(value);
            },
          },
        },
      },
    },
  });
}

export function renderExpenseAnalysisCharts(analysis, categoryCanvas, comparisonCanvas) {
  const categoryEmpty = document.querySelector("#analysis-category-empty");
  const comparisonEmpty = document.querySelector("#analysis-comparison-empty");
  const hasCategories = analysis.current.categories.length > 0;
  const hasComparison = analysis.previous.hasData;
  categoryEmpty.classList.toggle("is-hidden", hasCategories);
  comparisonEmpty.classList.toggle("is-hidden", hasComparison);

  if (categoryCanvas.chartInstance) categoryCanvas.chartInstance.destroy();
  if (comparisonCanvas.chartInstance) comparisonCanvas.chartInstance.destroy();

  categoryCanvas.chartInstance = new Chart(categoryCanvas, {
    type: "doughnut",
    data: {
      labels: analysis.current.categories.map((entry) => entry.category),
      datasets: [{
        data: analysis.current.categories.map((entry) => entry.amount),
        backgroundColor: ["#20c997", "#4b9dde", "#b28afb", "#f0ad4e", "#ef6c78"],
        borderColor: "#192a32",
        borderWidth: 3,
        hoverOffset: 5,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "64%",
      plugins: {
        legend: {
          position: "bottom",
          labels: {
            color: "#94a3b8",
            padding: 14,
            usePointStyle: true,
            pointStyle: "circle",
            font: { family: "DM Sans", size: 10 },
          },
        },
        tooltip: {
          callbacks: {
            label(context) {
              return `${context.label}: ${new Intl.NumberFormat("pt-BR", {
                style: "currency",
                currency: "BRL",
              }).format(context.raw)}`;
            },
          },
        },
      },
    },
  });

  comparisonCanvas.chartInstance = new Chart(comparisonCanvas, {
    type: "bar",
    data: {
      labels: [analysis.previous.label, "Mês atual (até hoje)"],
      datasets: [{
        label: "Despesas",
        data: [analysis.previous.expense, analysis.current.expense],
        backgroundColor: ["rgba(148, 163, 184, .65)", "#ef4444"],
        borderRadius: 5,
        maxBarThickness: 54,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label(context) {
              return `Despesas: ${new Intl.NumberFormat("pt-BR", {
                style: "currency",
                currency: "BRL",
              }).format(context.raw)}`;
            },
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { display: false },
          ticks: { color: "#94a3b8", font: { family: "DM Sans", size: 9 }, maxRotation: 0 },
        },
        y: {
          beginAtZero: true,
          grid: { color: "rgba(148, 163, 184, .09)" },
          border: { display: false },
          ticks: {
            color: "#94a3b8",
            font: { family: "DM Sans", size: 9 },
            maxTicksLimit: 5,
            callback(value) {
              return new Intl.NumberFormat("pt-BR", {
                notation: "compact",
                maximumFractionDigits: 1,
              }).format(value);
            },
          },
        },
      },
    },
  });
}

export function renderReportCharts(transactions) {
  const now = new Date();
  const periods = Array.from({ length: 6 }, (_, index) => {
    const date = new Date(now.getFullYear(), now.getMonth() - 5 + index, 1);
    return {
      date,
      key: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`,
      label: new Intl.DateTimeFormat("pt-BR", { month: "short" }).format(date).replace(".", ""),
      income: 0,
      expense: 0,
      categories: new Map(),
    };
  });

  transactions.forEach((transaction) => {
    const [year, month, day] = transaction.date.split("-").map(Number);
    const date = new Date(year, month - 1, day);
    if (date > now) return;
    const key = `${year}-${String(month).padStart(2, "0")}`;
    const period = periods.find((item) => item.key === key);
    if (!period) return;
    period[transaction.type] += transaction.amount;
    if (transaction.type === "expense") {
      period.categories.set(
        transaction.category,
        (period.categories.get(transaction.category) ?? 0) + transaction.amount,
      );
    }
  });

  const monthlyCanvas = document.querySelector("#reports-monthly-chart");
  const categoryCanvas = document.querySelector("#reports-category-chart");
  const comparisonCanvas = document.querySelector("#reports-comparison-chart");
  const categoryEmpty = document.querySelector("#reports-category-empty");
  const comparisonEmpty = document.querySelector("#reports-comparison-empty");
  const currentMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const previousMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const currentKey = `${currentMonth.getFullYear()}-${String(currentMonth.getMonth() + 1).padStart(2, "0")}`;
  const previousKey = `${previousMonth.getFullYear()}-${String(previousMonth.getMonth() + 1).padStart(2, "0")}`;
  const current = periods.find((item) => item.key === currentKey);
  const previous = periods.find((item) => item.key === previousKey);
  const previousDays = Math.min(now.getDate(), new Date(
    previousMonth.getFullYear(),
    previousMonth.getMonth() + 1,
    0,
  ).getDate());
  const comparable = { income: 0, expense: 0, hasTransactions: false };
  transactions.forEach((transaction) => {
    const [year, month, day] = transaction.date.split("-").map(Number);
    const key = `${year}-${String(month).padStart(2, "0")}`;
    if (key === currentKey && day <= now.getDate()) {
      comparable[transaction.type] += transaction.amount;
      comparable.hasTransactions = true;
    } else if (key === previousKey && day <= previousDays) {
      comparable[`${transaction.type}Previous`] = (comparable[`${transaction.type}Previous`] ?? 0) + transaction.amount;
      comparable.hasPreviousTransactions = true;
    }
  });

  const describeChange = (currentAmount, previousAmount) => currentAmount > previousAmount
    ? "subiram"
    : currentAmount < previousAmount
      ? "caíram"
      : "permaneceram estáveis";
  document.querySelector("#reports-comparison-copy").textContent = comparable.hasPreviousTransactions
    ? `Comparação até o dia ${now.getDate()}: receitas ${describeChange(comparable.income, comparable.incomePrevious ?? 0)} e despesas ${describeChange(comparable.expense, comparable.expensePrevious ?? 0)} em relação ao período equivalente do mês anterior.`
    : `Não há movimentações registradas em ${new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" }).format(previousMonth)} para comparar com o período atual.`;

  if (monthlyCanvas.chartInstance) monthlyCanvas.chartInstance.destroy();
  if (categoryCanvas.chartInstance) categoryCanvas.chartInstance.destroy();
  if (comparisonCanvas.chartInstance) comparisonCanvas.chartInstance.destroy();

  monthlyCanvas.chartInstance = new Chart(monthlyCanvas, {
    type: "bar",
    data: {
      labels: periods.map((item) => item.label),
      datasets: [
        { label: "Receitas", data: periods.map((item) => item.income), backgroundColor: "#20c997", borderRadius: 4, maxBarThickness: 28 },
        { label: "Despesas", data: periods.map((item) => item.expense), backgroundColor: "#ef4444", borderRadius: 4, maxBarThickness: 28 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          position: "bottom",
          labels: { color: "#94a3b8", usePointStyle: true, padding: 18, font: { family: "DM Sans", size: 10 } },
        },
        tooltip: { callbacks: { label: reportCurrencyLabel } },
      },
      scales: reportScales(),
    },
  });

  const categories = [...periods.reduce((totals, period) => {
    period.categories.forEach((amount, category) => {
      totals.set(category, (totals.get(category) ?? 0) + amount);
    });
    return totals;
  }, new Map()).entries()].sort((first, second) => second[1] - first[1]);
  categoryEmpty.classList.toggle("is-hidden", categories.length > 0);
  comparisonEmpty.classList.toggle("is-hidden", Boolean(comparable.hasPreviousTransactions));

  categoryCanvas.chartInstance = new Chart(categoryCanvas, {
    type: "doughnut",
    data: {
      labels: categories.map(([category]) => category),
      datasets: [{
        data: categories.map(([, amount]) => amount),
        backgroundColor: ["#20c997", "#4b9dde", "#b28afb", "#f0ad4e", "#ef6c78", "#60a5fa", "#a3e635", "#fb923c"],
        borderColor: "#192a32",
        borderWidth: 3,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "62%",
      plugins: {
        legend: { position: "bottom", labels: { color: "#94a3b8", usePointStyle: true, padding: 12, font: { family: "DM Sans", size: 9 } } },
        tooltip: { callbacks: { label: reportCurrencyLabel } },
      },
    },
  });

  comparisonCanvas.chartInstance = new Chart(comparisonCanvas, {
    type: "bar",
    data: {
      labels: ["Mês anterior (período equivalente)", "Mês atual (até hoje)"],
      datasets: [
        { label: "Receitas", data: [comparable.incomePrevious ?? 0, comparable.income], backgroundColor: "#20c997", borderRadius: 4, maxBarThickness: 45 },
        { label: "Despesas", data: [comparable.expensePrevious ?? 0, comparable.expense], backgroundColor: "#ef4444", borderRadius: 4, maxBarThickness: 45 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: "bottom", labels: { color: "#94a3b8", usePointStyle: true, padding: 15, font: { family: "DM Sans", size: 9 } } },
        tooltip: { callbacks: { label: reportCurrencyLabel } },
      },
      scales: reportScales(),
    },
  });
}

function reportCurrencyLabel(context) {
  return `${context.dataset.label}: ${new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(context.raw)}`;
}

function reportScales() {
  return {
    x: {
      grid: { display: false },
      border: { display: false },
      ticks: { color: "#94a3b8", font: { family: "DM Sans", size: 9 }, maxRotation: 0 },
    },
    y: {
      beginAtZero: true,
      grid: { color: "rgba(148, 163, 184, .09)" },
      border: { display: false },
      ticks: {
        color: "#94a3b8",
        font: { family: "DM Sans", size: 9 },
        maxTicksLimit: 5,
        callback(value) {
          return new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 }).format(value);
        },
      },
    },
  };
}
