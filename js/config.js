const DEFAULT_BASE = "https://phone-whisper-server.pages.dev";
const STORAGE_KEY = "nikolinus_chat_server_base";

export function getServerBase() {
  const param = new URLSearchParams(window.location.search).get("api");
  if (param) {
    const clean = param.replace(/\/+$/, "");
    localStorage.setItem(STORAGE_KEY, clean);
    return clean;
  }
  return (localStorage.getItem(STORAGE_KEY) || DEFAULT_BASE).replace(/\/+$/, "");
}

export function setServerBase(url) {
  const clean = (url || DEFAULT_BASE).trim().replace(/\/+$/, "");
  localStorage.setItem(STORAGE_KEY, clean);
  return clean;
}

export function getEndpoints() {
  const base = getServerBase();
  return {
    base,
    auth: `${base}/authentication`,
    db: `${base}/database`,
    functions: `${base}/functions`,
    storage: `${base}/storage`,
    media: base,
  };
}
