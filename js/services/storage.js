import { getEndpoints } from "../config.js";
import { apiFetch } from "./http.js";

const CHUNK_SIZE = 50 * 1024 * 1024;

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

export async function uploadFileSmart(path, file, contentType, onProgress) {
  if (file.size <= CHUNK_SIZE) {
    await uploadObject(path, file, contentType);
    return { storagePath: path };
  }
  const total = Math.ceil(file.size / CHUNK_SIZE);
  const parts = [];
  for (let i = 0; i < total; i++) {
    onProgress?.(i + 1, total);
    const slice = file.slice(i * CHUNK_SIZE, Math.min(file.size, (i + 1) * CHUNK_SIZE));
    const partPath = `${path}.part${i}`;
    await uploadObject(partPath, slice, "application/octet-stream");
    parts.push(partPath);
  }
  return { storageParts: parts };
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

export async function fetchMediaBlobUrl(msg) {
  if (!msg.storageParts?.length) return fetchObjectBlobUrl(msg.storagePath);
  const key = msg.storageParts[0];
  if (blobCache.has(key)) return blobCache.get(key);
  const blobs = [];
  for (const partPath of msg.storageParts) {
    const res = await apiFetch(`${getEndpoints().storage}/object/${partPath}`);
    if (!res.ok) throw new Error(`Download HTTP ${res.status}`);
    blobs.push(await res.blob());
  }
  const url = URL.createObjectURL(new Blob(blobs, { type: msg.mimeType || "application/octet-stream" }));
  blobCache.set(key, url);
  return url;
}
