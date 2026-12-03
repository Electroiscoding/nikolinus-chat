import { getEndpoints } from "../config.js";

const SESSION_KEY = "nikolinus_chat_session";

let refreshInFlight = null;

export function getSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

export function setSession(session) {
  if (!session) {
    localStorage.removeItem(SESSION_KEY);
    return;
  }
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

async function rotateToken() {
  if (refreshInFlight) return refreshInFlight;
  const cur = getSession();
  if (!cur?.refresh) return null;

  refreshInFlight = (async () => {
    try {
      const res = await fetch(`${getEndpoints().auth}/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refresh: cur.refresh }),
      });
      if (!res.ok) {
        setSession(null);
        return null;
      }
      const next = await res.json();
      setSession(next);
      return next;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

export async function apiFetch(url, options = {}, retry = true) {
  const session = getSession();
  const headers = new Headers(options.headers || {});
  if (session?.access && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${session.access}`);
  }

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && retry && session?.refresh) {
    const next = await rotateToken();
    if (next?.access) {
      headers.set("authorization", `Bearer ${next.access}`);
      return fetch(url, { ...options, headers });
    }
  }
  return res;
}

export async function apiJson(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !(options.body instanceof FormData) && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await apiFetch(url, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}
