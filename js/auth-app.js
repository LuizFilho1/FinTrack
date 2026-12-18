import {
  ensureServerSession,
  getServerSession,
  loginWithEmail,
  loginWithGoogle,
  logout,
  registerWithEmail,
  requestPasswordReset,
} from "./auth.js";
import { getFirebaseAuth, initializeFirebase } from "./firebase-client.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js";

const pageConfig = {
  login: {
    title: "Bem-vindo ao FinTrack",
    subtitle: "Acesse sua conta para continuar",
  },
  register: {
    title: "Crie sua conta",
    subtitle: "Comece a organizar suas finanças",
  },
  recover: {
    title: "Recuperar senha",
    subtitle: "Vamos ajudar você a acessar sua conta",
  },
};

const authMessage = document.querySelector("#auth-message");
const authTitle = document.querySelector("#auth-title");
const authSubtitle = document.querySelector("#auth-subtitle");
let firebaseReady = false;
let authReady = false;
let authActionInProgress = false;
let setupError = "";

function showMessage(message, type = "error") {
  authMessage.textContent = message;
  authMessage.dataset.state = type;
  authMessage.hidden = false;
}

function clearMessage() {
  authMessage.textContent = "";
  authMessage.hidden = true;
  delete authMessage.dataset.state;
}

function displayError(error) {
  const errors = {
    "auth/invalid-credential": "E-mail ou senha incorretos.",
    "auth/wrong-password": "E-mail ou senha incorretos.",
    "auth/user-not-found": "E-mail ou senha incorretos.",
    "auth/invalid-email": "Informe um endereço de e-mail válido.",
    "auth/operation-not-allowed": "Este método de login não está ativado no Firebase Authentication.",
    "auth/app-not-authorized": "Este domínio não está autorizado no Firebase. Adicione localhost ou 127.0.0.1 em Authentication → Settings → Authorized domains.",
    "auth/unauthorized-domain": "Este domínio não está autorizado no Firebase. Adicione localhost ou 127.0.0.1 em Authentication → Settings → Authorized domains.",
    "auth/too-many-requests": "Muitas tentativas de login. Aguarde um pouco e tente novamente.",
    "auth/user-disabled": "Esta conta está desativada. Entre em contato com o administrador do projeto.",
    "auth/api-key-not-valid": "A chave da configuração Web do Firebase é inválida. Confira js/firebase-config.js.",
    "auth/weak-password": "A senha não atende aos requisitos de segurança do Firebase.",
    "auth/email-already-in-use": "Não foi possível criar a conta com esses dados. Tente entrar ou recuperar sua senha.",
    "auth/popup-closed-by-user": "A janela do Google foi fechada antes de concluir o login.",
    "auth/popup-blocked": "O navegador bloqueou a janela do Google. Permita pop-ups e tente novamente.",
    "auth/network-request-failed": "Falha de conexão. Verifique a internet e tente novamente.",
  };
  if (error?.code && errors[error.code]) return errors[error.code];
  if (error?.name === "AuthSessionError" && error.message) return error.message;
  if (error instanceof TypeError) {
    return "Não foi possível conectar ao servidor FinTrack. Inicie python3 server.py e acesse localhost:8000.";
  }
  if (error?.message?.includes("Firebase ainda não está configurado")) {
    return error.message;
  }
  return "Não foi possível concluir a solicitação. Confira os dados e tente novamente.";
}

function setBusy(form, busy, label) {
  form.querySelectorAll("button").forEach((button) => {
    button.disabled = busy || !authReady;
    button.classList.toggle("is-loading", busy && button.type === "submit");
  });
  const submitLabel = form.querySelector("[data-idle-label]");
  if (submitLabel) {
    if (!submitLabel.dataset.originalLabel) {
      submitLabel.dataset.originalLabel = submitLabel.textContent;
    }
    submitLabel.textContent = busy ? label : submitLabel.dataset.originalLabel;
  }
}

function currentPage() {
  const requested = window.location.hash.replace(/^#\/?/, "");
  return Object.hasOwn(pageConfig, requested) ? requested : "login";
}

function renderPage() {
  const page = currentPage();
  document.querySelectorAll("[data-auth-page]").forEach((form) => {
    form.hidden = form.dataset.authPage !== page;
    form.reset();
    setBusy(form, false, "");
  });
  authTitle.textContent = pageConfig[page].title;
  authSubtitle.textContent = pageConfig[page].subtitle;
  document.title = `${pageConfig[page].title} | FinTrack`;
  clearMessage();
  if (setupError) showMessage(setupError);
}

function validateEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

document.querySelectorAll("[data-toggle-password]").forEach((button) => {
  button.addEventListener("click", () => {
    const input = document.getElementById(button.dataset.togglePassword);
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    button.textContent = show ? "Ocultar" : "Mostrar";
    button.setAttribute("aria-label", show ? "Ocultar senha" : "Mostrar senha");
    button.setAttribute("aria-pressed", String(show));
    input.focus();
  });
});

document.querySelector("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const email = form.elements.email.value.trim();
  const password = form.elements.password.value;
  clearMessage();
  if (!validateEmail(email) || !password) {
    showMessage("Informe um e-mail válido e sua senha.");
    (!validateEmail(email) ? form.elements.email : form.elements.password).focus();
    return;
  }
  setBusy(form, true, "Entrando…");
  authActionInProgress = true;
  try {
    await loginWithEmail(email, password);
    window.location.replace("/");
  } catch (error) {
    console.error("Falha no login FinTrack.", error?.code || error?.name || "erro desconhecido");
    if (getFirebaseAuth().currentUser) await signOut(getFirebaseAuth());
    authActionInProgress = false;
    showMessage(displayError(error));
    setBusy(form, false, "");
  }
});

document.querySelector("#register-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const name = form.elements.name.value.trim();
  const email = form.elements.email.value.trim();
  const password = form.elements.password.value;
  const confirmation = form.elements.confirmPassword.value;
  clearMessage();
  if (!name || !validateEmail(email) || !password || !confirmation) {
    showMessage("Preencha todos os campos obrigatórios com valores válidos.");
    return;
  }
  if (password.length < 6) {
    showMessage("A senha deve ter pelo menos 6 caracteres.");
    form.elements.password.focus();
    return;
  }
  if (password !== confirmation) {
    showMessage("As senhas não correspondem. Confira a confirmação.");
    form.elements.confirmPassword.focus();
    return;
  }
  setBusy(form, true, "Criando conta…");
  authActionInProgress = true;
  try {
    await registerWithEmail(name, email, password);
    window.location.replace("/");
  } catch (error) {
    console.error("Falha no cadastro FinTrack.", error?.code || error?.name || "erro desconhecido");
    if (getFirebaseAuth().currentUser) await signOut(getFirebaseAuth());
    authActionInProgress = false;
    showMessage(displayError(error));
    setBusy(form, false, "");
  }
});

document.querySelector("#recover-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const email = form.elements.email.value.trim();
  clearMessage();
  if (!validateEmail(email)) {
    showMessage("Informe um endereço de e-mail válido.");
    form.elements.email.focus();
    return;
  }
  setBusy(form, true, "Enviando…");
  try {
    await requestPasswordReset(email);
  } catch (error) {
    if (!["auth/user-not-found", "auth/invalid-email"].includes(error?.code)) {
      showMessage(displayError(error));
      setBusy(form, false, "");
      return;
    }
  }
  setBusy(form, false, "");
  showMessage(
    "Se houver uma conta associada a este e-mail, você receberá instruções para redefinir sua senha.",
    "success",
  );
});

document.querySelectorAll("[data-google-sign-in]").forEach((button) => {
  button.addEventListener("click", async () => {
    clearMessage();
    authActionInProgress = true;
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.querySelector("svg").hidden = true;
    const spinner = document.createElement("span");
    spinner.className = "auth-spinner is-visible";
    spinner.setAttribute("aria-hidden", "true");
    button.prepend(spinner);
    try {
      await loginWithGoogle();
      window.location.replace("/");
    } catch (error) {
      if (getFirebaseAuth().currentUser) await signOut(getFirebaseAuth());
      authActionInProgress = false;
      showMessage(displayError(error));
      button.disabled = false;
      button.removeAttribute("aria-busy");
      button.querySelector(".auth-spinner")?.remove();
      button.querySelector("svg").hidden = false;
    }
  });
});

window.addEventListener("hashchange", renderPage);
renderPage();

try {
  await initializeFirebase();
  firebaseReady = true;
  const auth = getFirebaseAuth();
  const serverSession = await getServerSession();
  authReady = true;
  document.querySelectorAll(".auth-form button").forEach((button) => {
    button.disabled = false;
  });
  if (serverSession?.authenticated && !auth.currentUser) {
    await logout();
  }
  onAuthStateChanged(auth, async (user) => {
    if (!user || !firebaseReady || authActionInProgress) return;
    try {
      await ensureServerSession(user);
      window.location.replace("/");
    } catch (error) {
      showMessage(displayError(error));
    }
  });
} catch (error) {
  setupError = displayError(error);
  document.querySelectorAll(".auth-form button").forEach((button) => {
    button.disabled = true;
  });
  showMessage(setupError);
}
