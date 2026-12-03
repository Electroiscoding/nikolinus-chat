import { getEndpoints } from "../config.js";
import { apiJson, getSession, setSession } from "./http.js";

export async function signUp({ email, password, displayName }) {
  const data = await apiJson(`${getEndpoints().auth}/signup`, {
    method: "POST",
    body: JSON.stringify({ email, password, displayName }),
  });
  setSession(data);
  return data;
}

export async function signIn({ email, password }) {
  const data = await apiJson(`${getEndpoints().auth}/signin`, {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  setSession(data);
  return data;
}

export async function getMe() {
  return apiJson(`${getEndpoints().auth}/me`);
}

export async function signOut() {
  const cur = getSession();
  if (cur?.refresh) {
    await fetch(`${getEndpoints().auth}/signout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh: cur.refresh }),
    }).catch(() => {});
  }
  setSession(null);
}
