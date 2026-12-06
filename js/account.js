// ACCOUNT AND CLOUD SYNC

const ACCOUNT_KEYS = {
	session: "kuic_session",
	refresh: "kuic_refresh",
	account: "kuic_account",
	base: "kuic_sync_base",
	user: "kuic_sync_user",
};
const AUTH_TIMEOUT_MS = 15000;
const CLOUD_TIMEOUT_MS = 10000;
const SYNC_DELAY_MS = 1500;
const SYNC_RETRY_MS = 30000;
const MAX_SYNC_ROUNDS = 3;
const MIN_PASSWORD_LENGTH = 6;
const SYNC_LABELS = {
	idle: "Pendiente",
	syncing: "Sincronizando…",
	ok: "Sincronizado",
	offline: "Sin conexión",
	error: "No se pudo sincronizar",
};

const AUTH_ERRORS = {
	invalid_credentials: "Correo o contraseña incorrectos.",
	email_not_confirmed: "Confirma tu correo antes de iniciar sesión.",
	user_already_exists: "Este correo ya tiene una cuenta. Inicia sesión; también sirve la de STOX, Banker u OnlyFrens.",
	email_exists: "Este correo ya tiene una cuenta. Inicia sesión; también sirve la de STOX, Banker u OnlyFrens.",
	weak_password: "La contraseña es demasiado débil.",
	email_address_invalid: "El correo no es válido.",
	validation_failed: "Revisa los datos introducidos.",
	over_request_rate_limit: "Demasiados intentos. Espera un momento.",
	over_email_send_rate_limit: "Se enviaron demasiados correos. Intenta más tarde.",
	signup_disabled: "El registro de cuentas está desactivado.",
	same_password: "La nueva contraseña debe ser distinta a la actual.",
	otp_expired: "El enlace caducó o ya se usó. Pide uno nuevo.",
	bad_jwt: "Tu sesión caducó. Inicia sesión de nuevo.",
	session_not_found: "Tu sesión caducó. Inicia sesión de nuevo.",
	no_authorization: "Tu sesión caducó. Inicia sesión de nuevo.",
};
const GENERIC_AUTH_ERROR = "No se pudo completar la acción. Intenta de nuevo.";
const AUTH_TITLES = {
	login: "Cuenta",
	register: "Cuenta",
	forgot: "Recuperar contraseña",
	reset: "Nueva contraseña",
};

// Account of this device, null without a session
let cloudAccount = null;
let syncStatus = "idle";
let syncPromise = null;
let syncAgain = false;
let pushTimer = null;
let retryTimer = null;
let authBusy = false;
let recoverySession = null;

const authScreen = document.getElementById("authScreen");
const authHeading = document.getElementById("authHeading");
const authTabs = document.getElementById("authTabs");
const settingsAccount = document.getElementById("settingsAccount");

// STORAGE
function keyGet(key) {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function keySet(key, value) {
	try {
		localStorage.setItem(key, value);
	} catch {
		// The session is simply not remembered
	}
}

function keyRemove(key) {
	try {
		localStorage.removeItem(key);
	} catch {
		// Nothing else we can do
	}
}

function readJsonKey(key) {
	try {
		return JSON.parse(keyGet(key));
	} catch {
		return null;
	}
}

function storeSession(session) {
	keySet(ACCOUNT_KEYS.session, session.access_token);
	keySet(ACCOUNT_KEYS.refresh, session.refresh_token);
}

function clearSession() {
	keyRemove(ACCOUNT_KEYS.session);
	keyRemove(ACCOUNT_KEYS.refresh);
	keyRemove(ACCOUNT_KEYS.account);
}

// What the cloud held the last time this device synced
function readSyncBase() {
	const base = readJsonKey(ACCOUNT_KEYS.base);
	if (!base || typeof base.version !== "number") return null;

	const data = parseImportData(base.data);
	return data ? { version: base.version, data } : null;
}

function saveSyncBase(version, data) {
	keySet(ACCOUNT_KEYS.base, JSON.stringify({ version, data }));
}

// REQUESTS
function accountError(message, code, status = 0) {
	const error = new Error(message);
	error.code = code;
	error.status = status;
	return error;
}

async function authRequest(path, body, { method = "POST", token } = {}) {
	if (!navigator.onLine) throw accountError("Sin conexión a internet.", "network");

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), AUTH_TIMEOUT_MS);

	try {
		const res = await fetch(`${SUPABASE_URL}/auth/v1${path}`, {
			method,
			headers: {
				"Content-Type": "application/json",
				apikey: SUPABASE_KEY,
				...(token ? { Authorization: `Bearer ${token}` } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: controller.signal,
		});

		const data = await res.json().catch(() => null);
		if (!res.ok) {
			const code = data?.error_code ?? data?.error;
			throw accountError(AUTH_ERRORS[code] ?? GENERIC_AUTH_ERROR, "auth", res.status);
		}
		return data;
	} catch (err) {
		if (err.code) throw err;
		if (err.name === "AbortError") {
			throw accountError("Tiempo de espera agotado. Verifica tu conexión.", "network");
		}
		throw accountError("No hay conexión con el servidor.", "network");
	} finally {
		clearTimeout(timeoutId);
	}
}

function signIn(email, password) {
	return authRequest("/token?grant_type=password", { email, password });
}

// Returns null when the project asks the person to confirm the email first
async function signUpWithEmail(email, password) {
	const redirectTo = encodeURIComponent(AUTH_REDIRECT_URL);
	const data = await authRequest(`/signup?redirect_to=${redirectTo}`, { email, password });
	return data.access_token ? data : null;
}

// Resolves "ok", "invalid" (the refresh token is unusable) or "error" (network or server failure)
async function refreshRequest() {
	const refreshToken = keyGet(ACCOUNT_KEYS.refresh);
	if (!refreshToken) return "invalid";

	try {
		const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
			method: "POST",
			headers: { "Content-Type": "application/json", apikey: SUPABASE_KEY },
			body: JSON.stringify({ refresh_token: refreshToken }),
		});
		const data = await res.json().catch(() => null);

		if (res.ok && data?.access_token) {
			storeSession(data);
			return "ok";
		}
		return res.status >= 400 && res.status < 500 && res.status !== 429 ? "invalid" : "error";
	} catch {
		return "error";
	}
}

// Parallel requests that fail together share a single refresh
let refreshing = null;

function refreshSession() {
	if (!refreshing) {
		refreshing = refreshRequest().finally(() => {
			refreshing = null;
		});
	}
	return refreshing;
}

// Supabase returns the session or an error in the URL hash, wiped right away so tokens never stay in the address bar
function readAuthRedirect() {
	const params = new URLSearchParams(location.hash.slice(1));
	const hasSession = params.has("access_token");
	const errorCode = params.get("error_code") ?? params.get("error");
	if (!hasSession && !errorCode) return null;

	history.replaceState(null, "", location.pathname + location.search);

	if (!hasSession) {
		return { type: "error", message: AUTH_ERRORS[errorCode] ?? GENERIC_AUTH_ERROR };
	}

	return {
		type: params.get("type") === "recovery" ? "recovery" : "session",
		session: { access_token: params.get("access_token"), refresh_token: params.get("refresh_token") },
	};
}

async function cloudRequest(path, { method = "GET", body, prefer, isRetry = false } = {}) {
	if (!navigator.onLine) throw accountError("Sin conexión a internet.", "network");

	const token = keyGet(ACCOUNT_KEYS.session);
	if (!token) throw accountError("Tu sesión caducó. Inicia sesión de nuevo.", "session", 401);

	const controller = new AbortController();
	const timeoutId = setTimeout(() => controller.abort(), CLOUD_TIMEOUT_MS);

	try {
		const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
			method,
			headers: {
				"Content-Type": "application/json",
				apikey: SUPABASE_KEY,
				Authorization: `Bearer ${token}`,
				...(prefer ? { Prefer: prefer } : {}),
			},
			body: body ? JSON.stringify(body) : undefined,
			signal: controller.signal,
		});

		// An expired access token is renewed once before the request is retried
		if (res.status === 401 && !isRetry) {
			const renewed = await refreshSession();
			if (renewed === "ok") return cloudRequest(path, { method, body, prefer, isRetry: true });
			if (renewed === "invalid") handleSessionExpired();
		}

		const data = await res.json().catch(() => null);
		if (!res.ok) throw accountError("Error de conexión con el servidor.", "server", res.status);
		return data;
	} catch (err) {
		if (err.code) throw err;
		throw accountError("No hay conexión con el servidor.", "network");
	} finally {
		clearTimeout(timeoutId);
	}
}

// MERGE
// Joins two versions of a list by id, using what both started from to tell edits from deletions
function mergeById(base, local, remote) {
	const toMap = (list) => new Map(list.map((item) => [item.id, item]));
	const baseMap = toMap(base);
	const localMap = toMap(local);
	const remoteMap = toMap(remote);
	const changed = (item, old) => !old || JSON.stringify(item) !== JSON.stringify(old);
	const kept = new Map();

	for (const id of new Set([...localMap.keys(), ...remoteMap.keys()])) {
		const mine = localMap.get(id);
		const theirs = remoteMap.get(id);
		const old = baseMap.get(id);

		if (mine && theirs) kept.set(id, changed(mine, old) ? mine : theirs);
		else if (mine && changed(mine, old)) kept.set(id, mine);
		else if (theirs && changed(theirs, old)) kept.set(id, theirs);
	}

	// The order of this device wins when it was rearranged here, otherwise the order of the cloud
	const baseIds = base.map((item) => item.id);
	const localIds = local.map((item) => item.id);
	const remoteIds = remote.map((item) => item.id);
	const common = (ids, other) => ids.filter((id) => other.includes(id));
	const reordered = base.length === 0 || common(localIds, baseIds).join() !== common(baseIds, localIds).join();
	const order = reordered ? [...localIds, ...remoteIds] : [...remoteIds, ...localIds];

	return [...new Set(order)].filter((id) => kept.has(id)).map((id) => kept.get(id));
}

// base is null the first time this device meets the cloud copy
function mergeData(base, local, remote) {
	const columns = mergeById(base?.columns ?? [], local.columns, remote.columns);
	const tasks = mergeById(base?.tasks ?? [], local.tasks, remote.tasks);

	// A list deleted on one side comes back when the other side still has tasks in it
	const known = new Map([...(base?.columns ?? []), ...remote.columns, ...local.columns].map((c) => [c.id, c]));
	const present = new Set(columns.map((c) => c.id));

	for (const task of tasks) {
		if (present.has(task.columnId) || !known.has(task.columnId)) continue;
		columns.push(known.get(task.columnId));
		present.add(task.columnId);
	}

	return { columns, tasks: tasks.filter((task) => present.has(task.columnId)) };
}

// SYNC
function readLocalData() {
	return parseImportData({ columns: columnList, tasks: taskList });
}

function sameData(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}

function hasUnsyncedChanges() {
	const base = readSyncBase();
	return !base || !sameData(base.data, readLocalData());
}

function setSyncStatus(status) {
	syncStatus = status;
	renderAccountSettings();
}

function scheduleCloudPush() {
	if (!cloudAccount) return;
	clearTimeout(pushTimer);
	pushTimer = setTimeout(syncNow, SYNC_DELAY_MS);
}

function scheduleRetry() {
	clearTimeout(retryTimer);
	if (cloudAccount) retryTimer = setTimeout(syncNow, SYNC_RETRY_MS);
}

// One sync pass, it resolves false when another device wrote first and the pass must be repeated
async function syncRound() {
	const local = readLocalData();
	if (!local) throw accountError("Los datos de este dispositivo no son válidos.", "local");

	const rows = await cloudRequest("/kuic_data?select=data,version");
	const row = rows?.[0];

	// First upload of this account
	if (!row) {
		try {
			const created = await cloudRequest("/kuic_data", {
				method: "POST",
				body: { data: local },
				prefer: "return=representation",
			});
			saveSyncBase(created[0].version, local);
			return true;
		} catch (err) {
			if (err.status === 409) return false;
			throw err;
		}
	}

	const remote = parseImportData(row.data);
	if (!remote) throw accountError("Los datos de la nube no son válidos.", "remote");

	const base = readSyncBase();
	const untouched = keyGet("tasks") === null;
	let merged = local;

	// Nothing was ever saved here: the cloud copy replaces the sample tasks
	if (!base && untouched) merged = remote;
	else if (!base || base.version !== row.version) merged = mergeData(base?.data ?? null, local, remote);

	if (!sameData(merged, local)) {
		// Something changed while the cloud answered, so this pass is discarded
		if (!sameData(readLocalData(), local) || isEditingTask()) return false;
		applyCloudData(merged);
	}

	if (sameData(merged, remote)) {
		saveSyncBase(row.version, remote);
		return true;
	}

	const updated = await cloudRequest(`/kuic_data?user_id=eq.${cloudAccount.id}&version=eq.${row.version}`, {
		method: "PATCH",
		body: { data: merged },
		prefer: "return=representation",
	});

	// The version moved: another device uploaded first
	if (!updated?.length) return false;

	saveSyncBase(updated[0].version, merged);
	return true;
}

async function runSync() {
	setSyncStatus("syncing");

	try {
		for (let round = 0; round < MAX_SYNC_ROUNDS; round++) {
			if (await syncRound()) {
				setSyncStatus("ok");
				return;
			}
		}
		setSyncStatus("error");
		scheduleRetry();
	} catch (err) {
		if (!cloudAccount) return;
		setSyncStatus(err.code === "network" ? "offline" : "error");
		scheduleRetry();
	}
}

// Runs one sync at a time; a request made meanwhile is served by one more pass
function syncNow() {
	if (!cloudAccount || !storageWritable) return Promise.resolve();

	clearTimeout(pushTimer);
	clearTimeout(retryTimer);

	if (syncPromise) {
		syncAgain = true;
		return syncPromise;
	}

	syncPromise = (async () => {
		do {
			syncAgain = false;
			await runSync();
		} while (syncAgain && cloudAccount);
	})().finally(() => {
		syncPromise = null;
	});

	return syncPromise;
}

// SESSION
function setAccount(user) {
	cloudAccount = { id: user.id, email: user.email };
	keySet(ACCOUNT_KEYS.account, JSON.stringify(cloudAccount));
}

function handleSessionExpired() {
	if (!cloudAccount) return;

	clearTimeout(pushTimer);
	clearTimeout(retryTimer);
	clearSession();
	cloudAccount = null;
	renderAccountSettings();
	showNotice("Tu sesión caducó. Inicia sesión de nuevo. Tus notas siguen en este dispositivo.");
}

async function finishSignIn(session) {
	storeSession(session);

	try {
		const user = await authRequest("/user", null, { method: "GET", token: session.access_token });
		const previous = keyGet(ACCOUNT_KEYS.user);

		// Notes of another account never mix into this one
		if (previous && previous !== user.id) {
			keyRemove(ACCOUNT_KEYS.base);
			applyCloudData({ columns: [], tasks: [] });
		}

		keySet(ACCOUNT_KEYS.user, user.id);
		setAccount(user);
	} catch (err) {
		clearSession();
		throw err;
	}

	closeAuth();
	renderAccountSettings();
	showToast("Sesión iniciada");
	syncNow();
}

async function logout() {
	if (hasUnsyncedChanges()) await syncNow();

	if (hasUnsyncedChanges()) {
		const confirmed = await openDialog({
			title: "Cerrar sesión",
			message: "Hay cambios que aún no se subieron a la nube. Seguirán en este dispositivo, pero no en tu cuenta.",
			confirmText: "Cerrar sesión",
			danger: true,
		});
		if (!confirmed) return;
	}

	endSession();
	showToast("Sesión cerrada");
}

// Revokes the session on the server when it can and forgets it here either way
function endSession() {
	const token = keyGet(ACCOUNT_KEYS.session);
	if (token) authRequest("/logout", null, { token }).catch(() => {});

	clearTimeout(pushTimer);
	clearTimeout(retryTimer);
	clearSession();
	cloudAccount = null;
	syncStatus = "idle";
	renderAccountSettings();
}

async function deleteCloudData() {
	const confirmed = await openDialog({
		title: "Borrar datos de la nube",
		message: "Se borra la copia de tus notas en la nube y se cierra la sesión. Las notas de este dispositivo no se tocan.",
		confirmText: "Borrar",
		danger: true,
	});
	if (!confirmed) return;

	try {
		await cloudRequest(`/kuic_data?user_id=eq.${cloudAccount.id}`, { method: "DELETE" });
	} catch (err) {
		showNotice(err.code === "network" ? err.message : "No se pudieron borrar los datos. Intenta de nuevo.");
		return;
	}

	keyRemove(ACCOUNT_KEYS.base);
	endSession();
	showToast("Datos de la nube borrados");
}

// AUTH SCREEN
function showNotice(message) {
	return openDialog({ title: "Cuenta", message, confirmText: "Entendido", alert: true });
}

function showAuthTab(tab) {
	authHeading.textContent = AUTH_TITLES[tab];
	authTabs.hidden = tab === "forgot" || tab === "reset";

	authTabs.querySelectorAll("[data-auth-tab]").forEach((button) => {
		button.classList.toggle("active", button.dataset.authTab === tab);
	});
	authScreen.querySelectorAll("[data-auth-form]").forEach((form) => {
		form.classList.toggle("active", form.dataset.authForm === tab);
	});
}

function openAuth(tab = "login") {
	showAuthTab(tab);
	settingsScreen.inert = true;
	authScreen.scrollTop = 0;
	authScreen.inert = false;
	authScreen.classList.add("open");
}

function closeAuth() {
	document.activeElement?.blur();
	authScreen.inert = true;
	authScreen.classList.remove("open");
	settingsScreen.inert = !settingsScreen.classList.contains("open");
	authScreen.querySelectorAll("input").forEach((input) => {
		input.value = "";
	});
}

function authValue(id) {
	return document.getElementById(id).value;
}

async function submitLogin() {
	const email = authValue("loginEmail").trim();
	const password = authValue("loginPassword");
	if (!email || !password) throw new Error("Escribe tu correo y tu contraseña.");

	await finishSignIn(await signIn(email, password));
}

async function submitRegister() {
	const email = authValue("registerEmail").trim();
	const password = authValue("registerPassword");

	if (!email.includes("@")) throw new Error("El correo no es válido.");
	if (password.length < MIN_PASSWORD_LENGTH) {
		throw new Error(`La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
	}
	if (password !== authValue("registerConfirm")) throw new Error("Las contraseñas no coinciden.");

	const session = await signUpWithEmail(email, password);
	if (session) {
		await finishSignIn(session);
		return;
	}

	showAuthTab("login");
	await showNotice("Te enviamos un correo. Confírmalo y luego inicia sesión.");
}

async function submitForgot() {
	const email = authValue("forgotEmail").trim();
	if (!email.includes("@")) throw new Error("El correo no es válido.");

	const redirectTo = encodeURIComponent(AUTH_REDIRECT_URL);
	await authRequest(`/recover?redirect_to=${redirectTo}`, { email });
	showAuthTab("login");
	await showNotice("Si el correo existe, recibirás un enlace para crear una contraseña nueva.");
}

async function submitReset() {
	const password = authValue("resetPassword");
	if (password.length < MIN_PASSWORD_LENGTH) {
		throw new Error(`La contraseña debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
	}

	await authRequest("/user", { password }, { method: "PUT", token: recoverySession.access_token });
	const session = recoverySession;
	recoverySession = null;
	await finishSignIn(session);
	showToast("Contraseña actualizada");
}

// Supabase handles the whole OAuth round trip and returns to AUTH_REDIRECT_URL with the session in the hash
function startGoogleLogin() {
	if (!navigator.onLine) {
		showNotice("Sin conexión a internet.");
		return;
	}
	const redirectTo = encodeURIComponent(AUTH_REDIRECT_URL);
	location.href = `${SUPABASE_URL}/auth/v1/authorize?provider=google&redirect_to=${redirectTo}`;
}

const AUTH_SUBMIT = {
	login: submitLogin,
	register: submitRegister,
	forgot: submitForgot,
	reset: submitReset,
};

authScreen.addEventListener("submit", async (event) => {
	event.preventDefault();
	if (authBusy) return;

	authBusy = true;
	try {
		await AUTH_SUBMIT[event.target.dataset.authForm]();
	} catch (err) {
		showNotice(err.message);
	} finally {
		authBusy = false;
	}
});

authScreen.addEventListener("click", (event) => {
	const tab = event.target.closest("[data-auth-tab]");
	if (tab) showAuthTab(tab.dataset.authTab);

	if (event.target.closest("[data-auth-action='google']")) startGoogleLogin();
	if (event.target.closest("#authBack")) closeAuth();
});

// The sign-in screen closes before the settings underneath do
document.addEventListener("keydown", (event) => {
	if (event.key !== "Escape" || !authScreen.classList.contains("open")) return;
	if (modalOverlay.classList.contains("visible")) return;

	event.stopImmediatePropagation();
	closeAuth();
});

// SETTINGS
function accountRow({ label, value = "", onClick = null, danger = false, chevron = false }) {
	const row = document.createElement(onClick ? "button" : "div");
	row.classList.add("settings-row", "settings-link");

	const text = document.createElement("span");
	text.textContent = label;
	row.append(text);

	if (value) {
		const detail = document.createElement("span");
		detail.classList.add("settings-row-value");
		detail.textContent = value;
		row.append(detail);
	}

	if (chevron) {
		const icon = document.createElement("img");
		icon.src = "./assets/icons/caret-right.svg";
		icon.alt = "";
		row.append(icon);
	}

	if (onClick) {
		row.classList.add("settings-row-button");
		row.addEventListener("click", onClick);
	}
	if (danger) row.classList.add("danger");

	return row;
}

function renderAccountSettings() {
	if (!cloudAccount) {
		settingsAccount.replaceChildren(
			accountRow({
				label: "Iniciar sesión",
				value: "Guarda tus notas en la nube",
				onClick: () => openAuth("login"),
				chevron: true,
			}),
		);
		return;
	}

	settingsAccount.replaceChildren(
		accountRow({ label: "Correo", value: cloudAccount.email }),
		accountRow({ label: "Notas en la nube", value: SYNC_LABELS[syncStatus] }),
		accountRow({ label: "Cerrar sesión", onClick: logout }),
		accountRow({ label: "Borrar datos de la nube", onClick: deleteCloudData, danger: true }),
	);
}

// BOOT
window.addEventListener("online", syncNow);
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible") syncNow();
});

function initAccount() {
	const account = readJsonKey(ACCOUNT_KEYS.account);
	if (keyGet(ACCOUNT_KEYS.session) && account?.id && account?.email) cloudAccount = account;
	renderAccountSettings();

	const redirect = readAuthRedirect();
	if (!redirect) {
		syncNow();
	} else if (redirect.type === "error") {
		showNotice(redirect.message);
	} else if (redirect.type === "recovery") {
		recoverySession = redirect.session;
		openAuth("reset");
	} else {
		finishSignIn(redirect.session).catch((err) => showNotice(err.message));
	}
}
