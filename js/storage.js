import { getFirebaseDatabase } from "./firebase-client.js";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  setDoc,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js";

const STORAGE_KEY = "fintrack.transactions.v1";
const TRANSACTION_TYPES = ["income", "expense"];

export const TRANSACTION_CATEGORIES = {
  income: ["Salário", "Freelance", "Vendas", "Outros"],
  expense: ["Alimentação", "Transporte", "Educação", "Saúde", "Lazer", "Moradia", "Compras", "Outros"],
};

function isValidDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const [year, month, day] = date.split("-").map(Number);
  const parsedDate = new Date(Date.UTC(year, month - 1, day));
  return parsedDate.getUTCFullYear() === year &&
    parsedDate.getUTCMonth() === month - 1 &&
    parsedDate.getUTCDate() === day;
}

function isValidTransaction(transaction) {
  return Boolean(
    transaction &&
    typeof transaction.id === "string" &&
    transaction.id.trim() !== "" &&
    typeof transaction.description === "string" &&
    transaction.description.trim() !== "" &&
    Number.isFinite(transaction.amount) &&
    transaction.amount > 0 &&
    TRANSACTION_TYPES.includes(transaction.type) &&
    isValidDate(transaction.date) &&
    (transaction.category === undefined ||
      TRANSACTION_CATEGORIES[transaction.type].includes(transaction.category))
  );
}

function validateTransactions(transactions) {
  if (!Array.isArray(transactions)) {
    throw new Error("Os dados salvos de transações estão em um formato inválido.");
  }

  const ids = new Set();
  for (const transaction of transactions) {
    if (!isValidTransaction(transaction)) {
      throw new Error("Uma ou mais transações salvas contêm dados inválidos.");
    }
    if (ids.has(transaction.id)) {
      throw new Error("Os dados salvos contêm identificadores de transação duplicados.");
    }
    ids.add(transaction.id);
  }
}

function normalizeTransactions(transactions) {
  return transactions.map((transaction) => ({
    ...transaction,
    category: transaction.category ?? "Outros",
  }));
}

function userCollection(userId, collectionName) {
  if (typeof userId !== "string" || !userId.trim()) {
    throw new Error("Não foi possível identificar o usuário autenticado.");
  }
  return collection(getFirebaseDatabase(), "users", userId, collectionName);
}

async function loadCollection(userId, collectionName) {
  const snapshot = await getDocs(userCollection(userId, collectionName));
  return snapshot.docs.map((entry) => ({ ...entry.data(), id: entry.id }));
}

export async function loadTransactions(userId) {
  const transactions = await loadCollection(userId, "transactions");
  validateTransactions(transactions);
  return normalizeTransactions(transactions);
}

export async function addTransaction(userId, transactions, transaction) {
  const reference = doc(userCollection(userId, "transactions"));
  const newTransaction = { ...transaction, id: reference.id };
  validateTransactions([...transactions, newTransaction]);
  await setDoc(reference, transaction);
  const updatedTransactions = [newTransaction, ...transactions];
  return updatedTransactions;
}

export async function updateTransaction(userId, transactions, id, updates) {
  const existingTransaction = transactions.find((transaction) => transaction.id === id);
  if (!existingTransaction) {
    throw new Error("A transação que você tentou editar não foi encontrada.");
  }

  const updatedTransactions = transactions.map((transaction) =>
    transaction.id === id ? { ...transaction, ...updates, id } : transaction
  );
  validateTransactions(updatedTransactions);
  const { id: transactionId, ...persistedTransaction } =
    updatedTransactions.find((transaction) => transaction.id === id);
  await setDoc(
    doc(userCollection(userId, "transactions"), transactionId),
    persistedTransaction,
  );
  return updatedTransactions;
}

export async function deleteTransaction(userId, transactions, id) {
  const updatedTransactions = transactions.filter((transaction) => transaction.id !== id);
  if (updatedTransactions.length === transactions.length) {
    throw new Error("A transação que você tentou excluir não foi encontrada.");
  }
  await deleteDoc(doc(userCollection(userId, "transactions"), id));
  return updatedTransactions;
}

function validateGoals(goals) {
  if (!Array.isArray(goals)) {
    throw new Error("Os dados salvos de metas estão em um formato inválido.");
  }
  const ids = new Set();
  goals.forEach((goal) => {
    if (
      !goal ||
      typeof goal.id !== "string" ||
      !goal.id.trim() ||
      typeof goal.name !== "string" ||
      !goal.name.trim() ||
      !Number.isFinite(goal.targetAmount) ||
      goal.targetAmount <= 0 ||
      ids.has(goal.id)
    ) {
      throw new Error("Uma ou mais metas salvas contêm dados inválidos.");
    }
    ids.add(goal.id);
  });
}

export async function loadGoals(userId) {
  const goals = await loadCollection(userId, "goals");
  validateGoals(goals);
  return goals;
}

export async function addGoal(userId, goals, goal) {
  const reference = doc(userCollection(userId, "goals"));
  const newGoal = { ...goal, id: reference.id };
  validateGoals([...goals, newGoal]);
  await setDoc(reference, goal);
  const updatedGoals = [newGoal, ...goals];
  return updatedGoals;
}

export async function deleteGoal(userId, goals, id) {
  const updatedGoals = goals.filter((goal) => goal.id !== id);
  if (updatedGoals.length === goals.length) {
    throw new Error("A meta que você tentou excluir não foi encontrada.");
  }
  await deleteDoc(doc(userCollection(userId, "goals"), id));
  return updatedGoals;
}

export async function clearUserCollection(userId, collectionName) {
  const references = (await getDocs(userCollection(userId, collectionName))).docs;
  for (let offset = 0; offset < references.length; offset += 450) {
    const batch = writeBatch(getFirebaseDatabase());
    references.slice(offset, offset + 450).forEach((entry) => batch.delete(entry.ref));
    await batch.commit();
  }
}

export function getLegacyFinancialData() {
  const readLegacyArray = (key) => {
    const saved = localStorage.getItem(key);
    if (saved === null) return [];
    const parsed = JSON.parse(saved);
    if (!Array.isArray(parsed)) {
      throw new Error("Os dados locais antigos estão em um formato inválido.");
    }
    return parsed;
  };
  return {
    transactions: readLegacyArray(STORAGE_KEY),
    goals: readLegacyArray("fintrack.goals.v1"),
  };
}
