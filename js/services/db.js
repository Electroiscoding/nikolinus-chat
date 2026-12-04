import { getEndpoints } from "../config.js";
import { apiFetch, apiJson } from "./http.js";

export async function addDoc(collection, data) {
  return apiJson(`${getEndpoints().db}/doc/${collection}`, {
    method: "POST",
    body: JSON.stringify(data),
  });
}

export async function putDoc(collection, id, data) {
  return apiJson(`${getEndpoints().db}/doc/${collection}/${id}`, {
    method: "PUT",
    body: JSON.stringify(data),
  });
}

export async function patchDoc(collection, id, data) {
  return apiJson(`${getEndpoints().db}/doc/${collection}/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
}

export async function getDoc(collection, id) {
  const res = await apiFetch(`${getEndpoints().db}/doc/${collection}/${id}`);
  if (res.status === 404) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

export async function queryDocs(q) {
  return apiJson(`${getEndpoints().db}/query`, {
    method: "POST",
    body: JSON.stringify(q),
  });
}

export function watchQuery(q, onDocs, onError) {
  const controller = new AbortController();
  const docs = new Map();

  const emit = () => {
    const list = Array.from(docs.values());
    if (q.orderBy?.[0]) {
      const [field, dir = "asc"] = q.orderBy[0];
      list.sort((a, b) => {
        const av = a[field] ?? "";
        const bv = b[field] ?? "";
        return dir === "desc" ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0);
      });
    }
    onDocs(list);
  };

  (async () => {
    while (!controller.signal.aborted) {
      let watchdog = null;
      const reqAbort = new AbortController();
      const onParentAbort = () => reqAbort.abort();
      controller.signal.addEventListener("abort", onParentAbort, { once: true });
      const resetWatchdog = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => reqAbort.abort(), 25000);
      };

      try {
        resetWatchdog();
        const res = await apiFetch(`${getEndpoints().db}/watch`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(q),
          signal: reqAbort.signal,
        });
        if (!res.ok || !res.body) throw new Error(`Watch HTTP ${res.status}`);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let eventName = "message";
        let dataLines = [];

        while (!controller.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          resetWatchdog();
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";

          for (const line of lines) {
            if (line === "") {
              if (dataLines.length) {
                const payload = JSON.parse(dataLines.join("\n"));
                if (eventName === "init") {
                  docs.clear();
                  for (const d of payload) docs.set(d.id, d);
                  emit();
                } else if (eventName === "upsert") {
                  docs.set(payload.id, payload);
                  emit();
                } else if (eventName === "remove") {
                  docs.delete(payload.id);
                  emit();
                }
              }
              eventName = "message";
              dataLines = [];
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        onError?.(err);
        await new Promise((r) => setTimeout(r, 2000));
      } finally {
        clearTimeout(watchdog);
        controller.signal.removeEventListener("abort", onParentAbort);
      }
    }
  })();

  return () => controller.abort();
}
