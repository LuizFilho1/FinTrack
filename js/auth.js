import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  getIdToken,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";
import { getFirebaseAuth } from "./firebase-client.js";

function getCsrfToken() {
  const cookie = document.cookie
    .split("; ")
    .find((entry) => entry.startsWith("fintrack_csrf="));
  if (!cookie) throw new Error("A proteção da sessão expirou. Atualize a página e tente novamente.");
  return decodeURIComponent(cookie.slice("fintrack_csrf=".length));
}

async function postSession(path, body = {}) {
  const response = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": getCsrfToken(),
    },
    body: JSON.stringify(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || "Não foi possível validar a sessão.");
    error.name = "AuthSessionError";
    throw error;
  }
  return result;
}

export async function createServerSession(user) {
  const idToken = await getIdToken(user, true);
  return postSession("/api/session", { idToken });
}

export async function getServerSession() {
  const response = await fetch("/api/session", {
    credentials: "same-origin",
    cache: "no-store",
  });
  if (response.status === 401) return null;
  if (!response.ok) {
    throw new Error("Não foi possível verificar sua sessão. Tente novamente.");
  }
  const session = await response.json();
  return session.authenticated ? session : null;
}

export async function loginWithEmail(email, password) {
  const auth = getFirebaseAuth();
  const { user } = await signInWithEmailAndPassword(auth, email, password);
  await createServerSession(user);
  return user;
}

export async function registerWithEmail(name, email, password) {
  const auth = getFirebaseAuth();
  const { user } = await createUserWithEmailAndPassword(auth, email, password);
  if (name) await updateProfile(user, { displayName: name });
  await createServerSession(user);
  return user;
}

export async function loginWithGoogle() {
  const auth = getFirebaseAuth();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  const { user } = await signInWithPopup(auth, provider);
  await createServerSession(user);
  return user;
}

export async function requestPasswordReset(email) {
  await sendPasswordResetEmail(getFirebaseAuth(), email);
}

export async function logout() {
  await postSession("/api/session/logout");
  await signOut(getFirebaseAuth());
}

export async function ensureServerSession(user) {
  const session = await getServerSession();
  if (session?.uid === user.uid) return session;
  return createServerSession(user);
}
