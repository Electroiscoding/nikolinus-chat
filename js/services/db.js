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

export async function deleteDoc(collection, id) {
  return apiJson(`${getEndpoints().db}/doc/${collection}/${id}`, {
    method: "DELETE",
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

function streamSSE(path, body, onEvent, onError) {
  const controller = new AbortController();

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
        const res = await apiFetch(`${getEndpoints().db}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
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
                onEvent(eventName, JSON.parse(dataLines.join("\n")));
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

export function watchQuery(q, onDocs, onError) {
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

  return streamSSE(
    "/watch",
    q,
    (eventName, payload) => {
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
    },
    onError
  );
}

export function presenceSet(channel, state, ttlMs = 10000) {
  return apiJson(`${getEndpoints().db}/presence`, {
    method: "POST",
    body: JSON.stringify({ channel, state, ttlMs }),
  });
}

export function presenceClear(channel) {
  return apiJson(`${getEndpoints().db}/presence`, {
    method: "POST",
    body: JSON.stringify({ channel, state: null }),
  });
}

export function presenceGet(channel) {
  return apiJson(`${getEndpoints().db}/presence/${encodeURIComponent(channel)}`);
}

export function presenceWatch(channel, onMembers, onError) {
  let members = {};
  return streamSSE(
    "/presence/watch",
    { channel },
    (eventName, payload) => {
      if (eventName === "init") {
        members = payload || {};
      } else if (eventName === "upsert") {
        members = { ...members, [payload.uid]: payload.state };
      } else if (eventName === "remove") {
        const { [payload.uid]: _, ...rest } = members;
        members = rest;
      } else {
        return;
      }
      onMembers(members);
    },
    onError
  );
}
