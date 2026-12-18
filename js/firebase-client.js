import { firebaseConfig } from "./firebase-config.js";
import { initializeApp } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js";
import {
  browserLocalPersistence,
  getAuth,
  setPersistence,
} from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";
import { getFirestore } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js";

const isConfigured = Boolean(
  firebaseConfig.apiKey &&
  firebaseConfig.authDomain &&
  firebaseConfig.projectId &&
  firebaseConfig.appId
);

let app;
let auth;
let db;

export async function initializeFirebase() {
  if (!isConfigured) {
    throw new Error("Firebase ainda não está configurado. Consulte as instruções do README.");
  }
  if (!app) {
    app = initializeApp(firebaseConfig);
    auth = getAuth(app);
    db = getFirestore(app);
    await setPersistence(auth, browserLocalPersistence);
  }
  return { app, auth, db };
}

export function getFirebaseAuth() {
  if (!auth) throw new Error("A autenticação Firebase não foi inicializada.");
  return auth;
}

export function getFirebaseDatabase() {
  if (!db) throw new Error("O Firestore não foi inicializado.");
  return db;
}

export function firebaseIsConfigured() {
  return isConfigured;
}
