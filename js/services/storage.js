import { getEndpoints } from "../config.js";
import { apiFetch } from "./http.js";

export async function uploadObject(path, fileOrBlob, contentType) {
  const res = await apiFetch(`${getEndpoints().storage}/object/${path}`, {
    method: "POST",
    headers: { "content-type": contentType || fileOrBlob.type || "application/octet-stream" },
    body: fileOrBlob,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Upload HTTP ${res.status}`);
  return data;
}

const blobCache = new Map();

export async function fetchObjectBlobUrl(path) {
  if (blobCache.has(path)) return blobCache.get(path);
  const res = await apiFetch(`${getEndpoints().storage}/object/${path}`);
  if (!res.ok) throw new Error(`Download HTTP ${res.status}`);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  blobCache.set(path, url);
  return url;
}
