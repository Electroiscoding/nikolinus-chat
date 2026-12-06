import { getMe, signIn, signOut, signUp } from "./services/auth.js";
import { addDoc, getDoc, patchDoc, presenceClear, presenceSet, presenceWatch, putDoc, queryDocs, watchQuery } from "./services/db.js";
import { getSession } from "./services/http.js";
import { extractMediaInfo, getMediaStreamUrl, synthesizeSpeech, transcribeAudio } from "./services/media.js";
import { fetchObjectBlobUrl, uploadObject } from "./services/storage.js";

const $ = (id) => document.getElementById(id);

const state = {
  mode: "signin",
  user: null,
  profile: null,
  activeChat: null,
  stopChatsWatch: null,
  stopMessagesWatch: null,
  stopTypingWatch: null,
  stopOnlineWatch: null,
  onlineTimer: null,
  onlineMembers: {},
  chats: [],
  typingTimer: null,
  lastTypingSentAt: 0,
  recorder: null,
  audioChunks: [],
  profilesCache: null,
  olderMessages: [],
  latestMessages: [],
  hasMoreOlder: false,
};

const normalizeUsername = (raw) => raw.trim().toLowerCase().replace(/^@/, "");

function showAuth() {
  state.stopChatsWatch?.();
  state.stopMessagesWatch?.();
  state.stopTypingWatch?.();
  state.stopOnlineWatch?.();
  clearInterval(state.onlineTimer);
  clearTimeout(state.typingTimer);
  $("chat-view").classList.add("hidden");
  $("auth-view").classList.remove("hidden");
}

function showChat() {
  $("auth-view").classList.add("hidden");
  $("chat-view").classList.remove("hidden");
}

function setAuthMode(mode) {
  state.mode = mode;
  const isSignup = mode === "signup";
  $("signup-extra").classList.toggle("hidden", !isSignup);
  $("auth-username").required = isSignup;
  $("auth-submit").textContent = isSignup ? "Create Account" : "Sign In";
  $("tab-signin").className = `py-2 text-sm font-medium rounded-lg transition ${!isSignup ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"}`;
  $("tab-signup").className = `py-2 text-sm font-medium rounded-lg transition ${isSignup ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"}`;
  $("auth-error").classList.add("hidden");
}

async function claimUsername(uid, rawUsername, displayName) {
  const username = normalizeUsername(rawUsername);
  if (!/^[a-z0-9_]{3,24}$/.test(username)) {
    throw new Error("Username must be 3–24 lowercase letters, numbers, or underscores.");
  }
  const existing = await queryDocs({ collection: "profiles", where: [["username", "==", username]], limit: 1 });
  if (existing.length && existing[0].id !== uid) {
    throw new Error(`@${username} is already taken.`);
  }
  return putDoc("profiles", uid, {
    username,
    displayName: displayName?.trim() || username,
    uid,
  });
}

async function loadSessionAndBoot() {
  const session = getSession();
  if (!session?.access) {
    showAuth();
    return;
  }
  try {
    state.user = await getMe();
    state.profile = await getDoc("profiles", state.user.id);
    if (!state.profile) {
      $("username-modal").classList.remove("hidden");
    } else {
      enterWorkspace();
    }
  } catch {
    await signOut();
    showAuth();
  }
}

function enterWorkspace() {
  $("username-modal").classList.add("hidden");
  showChat();
  $("me-display").textContent = state.profile.displayName || state.profile.username;
  $("me-handle").textContent = `@${state.profile.username}`;
  const av = $("me-avatar");
  if (av) av.textContent = (state.profile.displayName || state.profile.username || "?")[0].toUpperCase();
  startOnlinePresence();
  startChatsWatcher();
}

function peerIdOf(chat) {
  const myId = state.user.id;
  return (chat.members || []).find((m) => m !== myId) || myId;
}

function peerInfo(chat) {
  const peerId = peerIdOf(chat);
  return chat.memberProfiles?.[peerId] || { username: "unknown", displayName: "User" };
}

function startOnlinePresence() {
  state.stopOnlineWatch?.();
  clearInterval(state.onlineTimer);
  const beat = () =>
    presenceSet("online", { online: true, username: state.profile.username }, 25000).catch(() => {});
  beat();
  state.onlineTimer = setInterval(beat, 15000);
  state.stopOnlineWatch = presenceWatch("online", (members) => {
    state.onlineMembers = members || {};
    updatePeerHeader();
    if (state.chats.length) renderChatList(state.chats);
  });
}

function updatePeerHeader() {
  if (!state.activeChat) return;
  const peer = peerInfo(state.activeChat);
  const online = Boolean(state.onlineMembers[peerIdOf(state.activeChat)]);
  $("peer-name").textContent = peer.displayName || peer.username;
  $("peer-handle").textContent = `@${peer.username}${online ? " · Online" : ""}`;
}

function startChatsWatcher() {
  state.stopChatsWatch?.();
  state.stopChatsWatch = watchQuery(
    { collection: "chats", where: [["members", "array-contains", state.user.id]], orderBy: [["updated_at", "desc"]] },
    renderChatList,
    () => {
      $("connection-badge").textContent = "Reconnecting...";
    }
  );
}

function renderChatList(chats) {
  state.chats = chats;
  $("connection-badge").textContent = "Connected";
  const el = $("chat-list");
  el.innerHTML = "";
  if (!chats.length) {
    el.innerHTML = `<p class="text-xs text-slate-500 px-3 py-4">No conversations yet. Find a @username above.</p>`;
    return;
  }
  for (const chat of chats) {
    const peer = peerInfo(chat);
    const online = Boolean(state.onlineMembers[peerIdOf(chat)]);
    const active = state.activeChat?.id === chat.id;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `w-full text-left px-3 py-2.5 rounded-xl transition border ${
      active ? "bg-indigo-600/20 border-indigo-500/50" : "bg-transparent border-transparent hover:bg-elevated"
    }`;
    btn.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <span class="flex items-center gap-1.5 text-sm font-medium text-white truncate">
          <span class="w-2 h-2 rounded-full shrink-0 ${online ? "bg-emerald-400" : "bg-slate-600"}"></span>
          <span class="truncate">${escapeHtml(peer.displayName || peer.username)}</span>
        </span>
        <span class="text-[11px] text-indigo-400 shrink-0">@${escapeHtml(peer.username)}</span>
      </div>
      <div class="text-xs text-slate-400 truncate mt-0.5 pl-3.5">${escapeHtml(chat.lastMessage || "Start chatting")}</div>
    `;
    btn.onclick = () => openChat(chat);
    el.appendChild(btn);
  }
}

async function startOrOpenDm(targetProfile) {
  if (targetProfile.id === state.user.id) return;
  const chatId = `dm_${[state.user.id, targetProfile.id].sort().join("_")}`;
  let chat = await getDoc("chats", chatId);
  if (!chat) {
    chat = await putDoc("chats", chatId, {
      type: "dm",
      members: [state.user.id, targetProfile.id],
      memberProfiles: {
        [state.user.id]: { username: state.profile.username, displayName: state.profile.displayName },
        [targetProfile.id]: { username: targetProfile.username, displayName: targetProfile.displayName },
      },
      lastMessage: "",
    });
  }
  $("user-search-results").classList.add("hidden");
  $("user-search-input").value = "";
  openChat(chat);
}

function openChat(chat) {
  if (state.activeChat?.id && state.activeChat.id !== chat.id) clearTyping(state.activeChat.id);
  state.activeChat = chat;
  state.olderMessages = [];
  state.latestMessages = [];
  state.hasMoreOlder = false;
  $("sidebar-pane").classList.add("hidden", "md:flex");
  $("thread-pane").classList.remove("hidden");
  $("thread-pane").classList.add("flex");
  $("typing-indicator").classList.add("hidden");
  updatePeerHeader();
  $("composer-bar").classList.remove("hidden");

  state.stopTypingWatch?.();
  state.stopTypingWatch = presenceWatch(`typing:${chat.id}`, (members) => {
    const typers = Object.entries(members || {})
      .filter(([uid, s]) => uid !== state.user.id && s?.typing)
      .map(([, s]) => `@${s.name || "user"}`);
    const el = $("typing-indicator");
    if (typers.length) {
      el.textContent = `${typers.join(", ")} ${typers.length === 1 ? "is" : "are"} typing...`;
      el.classList.remove("hidden");
    } else {
      el.classList.add("hidden");
    }
  });

  state.stopMessagesWatch?.();
  state.stopMessagesWatch = watchQuery(
    { collection: `chats/${chat.id}/messages`, orderBy: [["created_at", "asc"]], limit: 50, limitToLast: true },
    (docs) => {
      state.latestMessages = docs;
      if (docs.length > 0 && state.olderMessages.length === 0) state.hasMoreOlder = true;
      renderMessages();
    }
  );
}

async function loadOlderMessages() {
  if (!state.activeChat) return;
  const all = [...state.olderMessages, ...state.latestMessages];
  if (!all.length) return;
  const batch = await queryDocs({
    collection: `chats/${state.activeChat.id}/messages`,
    orderBy: [["created_at", "desc"]],
    limit: 50,
    offset: all.length,
  });
  const older = batch.reverse();
  state.hasMoreOlder = older.length >= 50;
  if (older.length) {
    state.olderMessages = [...older, ...state.olderMessages];
  }
  renderMessages(true);
}

async function renderMessages(preserveScroll = false) {
  const box = $("messages-box");
  const prevHeight = box.scrollHeight;
  const seen = new Set();
  const messages = [...state.olderMessages, ...state.latestMessages].filter((m) => !seen.has(m.id) && seen.add(m.id));
  box.innerHTML = "";
  if (!messages.length) {
    box.innerHTML = `<div class="h-full flex items-center justify-center text-sm text-slate-500">Say hello to start the conversation.</div>`;
    return;
  }

  if (state.hasMoreOlder) {
    const wrap = document.createElement("div");
    wrap.className = "flex justify-center pb-2";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "px-3 py-1.5 rounded-xl bg-panel border border-slate-700/80 text-xs text-slate-300 hover:text-white hover:border-indigo-500 transition";
    btn.textContent = "Load older messages";
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = "Loading...";
      try {
        await loadOlderMessages();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = `Retry (${err.message})`;
      }
    };
    wrap.appendChild(btn);
    box.appendChild(wrap);
  }

  for (const m of messages) {
    const mine = m.senderId === state.user.id;
    const row = document.createElement("div");
    row.className = `flex ${mine ? "justify-end" : "justify-start"}`;

    const bubble = document.createElement("div");
    bubble.className = `max-w-[82%] sm:max-w-lg rounded-2xl px-3.5 py-2.5 text-sm space-y-1.5 shadow-sm ${
      mine ? "bg-indigo-600 text-white rounded-br-sm" : "bg-panel border border-slate-800/90 text-slate-100 rounded-bl-sm"
    }`;

    const meta = document.createElement("div");
    meta.className = `text-[11px] flex items-center justify-between gap-3 ${mine ? "text-indigo-200" : "text-slate-400"}`;
    meta.innerHTML = `<span>@${escapeHtml(m.senderUsername || "user")}</span><span>${new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>`;
    bubble.appendChild(meta);

    if (m.type === "image" && m.storagePath) {
      const img = document.createElement("img");
      img.className = "rounded-xl max-h-64 object-cover bg-surface";
      img.alt = m.fileName || "image";
      img.onload = () => (box.scrollTop = box.scrollHeight);
      fetchObjectBlobUrl(m.storagePath).then((u) => (img.src = u)).catch(() => {});
      bubble.appendChild(img);
    } else if (m.type === "audio" && m.storagePath) {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.className = "max-w-xs";
      fetchObjectBlobUrl(m.storagePath).then((u) => (audio.src = u)).catch(() => {});
      bubble.appendChild(audio);
    } else if (m.type === "file" && m.storagePath) {
      const link = document.createElement("button");
      link.type = "button";
      link.className = "underline text-xs font-medium";
      link.textContent = `Download ${m.fileName || "file"}`;
      link.onclick = async () => {
        const u = await fetchObjectBlobUrl(m.storagePath);
        window.open(u, "_blank");
      };
      bubble.appendChild(link);
    } else if (m.type === "media_link" && m.mediaMeta) {
      const card = document.createElement("div");
      card.className = "bg-surface/60 border border-slate-700/70 rounded-xl p-2.5 space-y-2";
      card.innerHTML = `
        <div class="text-xs font-semibold">${escapeHtml(m.mediaMeta.title || m.text)}</div>
        <audio controls preload="none" src="${getMediaStreamUrl(m.mediaMeta.url, "audio")}" class="w-full"></audio>
      `;
      bubble.appendChild(card);
    }

    if (m.text) {
      const p = document.createElement("p");
      p.className = "whitespace-pre-wrap break-words";
      p.textContent = m.text;
      bubble.appendChild(p);

      const ttsBtn = document.createElement("button");
      ttsBtn.type = "button";
      ttsBtn.title = "Listen (TTS)";
      ttsBtn.className = `inline-flex items-center gap-1 text-[11px] opacity-70 hover:opacity-100 transition`;
      ttsBtn.innerHTML = `<svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" d="M11 5L6 9H2v6h4l5 4V5zM15.54 8.46a5 5 0 010 7.07"/></svg>`;
      ttsBtn.onclick = async () => {
        ttsBtn.classList.add("animate-pulse");
        try {
          const url = await synthesizeSpeech(m.text);
          new Audio(url).play();
        } catch {
          ttsBtn.classList.add("text-rose-400");
        } finally {
          ttsBtn.classList.remove("animate-pulse");
        }
      };
      bubble.appendChild(ttsBtn);
    }

    row.appendChild(bubble);
    box.appendChild(row);
  }
  if (preserveScroll) {
    box.scrollTop = box.scrollHeight - prevHeight;
  } else {
    requestAnimationFrame(() => box.scrollTo({ top: box.scrollHeight, behavior: "smooth" }));
  }
}

async function sendMessage(payload) {
  if (!state.activeChat) return;
  const msg = await addDoc(`chats/${state.activeChat.id}/messages`, {
    senderId: state.user.id,
    senderUsername: state.profile.username,
    ...payload,
  });
  await patchDoc("chats", state.activeChat.id, {
    lastMessage: payload.text || `[${payload.type}]`,
  });
  return msg;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

$("tab-signin").onclick = () => setAuthMode("signin");
$("tab-signup").onclick = () => setAuthMode("signup");

$("auth-form").onsubmit = async (e) => {
  e.preventDefault();
  $("auth-error").classList.add("hidden");
  $("auth-submit").disabled = true;
  try {
    const email = $("auth-email").value.trim();
    const password = $("auth-password").value;
    if (state.mode === "signup") {
      const username = normalizeUsername($("auth-username").value);
      const displayName = $("auth-displayname").value.trim() || username;
      const res = await signUp({ email, password, displayName });
      state.user = res.user;
      state.profile = await claimUsername(res.user.id, username, displayName);
      enterWorkspace();
    } else {
      await signIn({ email, password });
      await loadSessionAndBoot();
    }
  } catch (err) {
    $("auth-error").textContent = err.message;
    $("auth-error").classList.remove("hidden");
  } finally {
    $("auth-submit").disabled = false;
  }
};

$("username-form").onsubmit = async (e) => {
  e.preventDefault();
  $("claim-error").classList.add("hidden");
  try {
    state.profile = await claimUsername(state.user.id, $("claim-username").value, $("claim-displayname").value);
    enterWorkspace();
  } catch (err) {
    $("claim-error").textContent = err.message;
    $("claim-error").classList.remove("hidden");
  }
};

$("mobile-back-btn").onclick = () => {
  $("thread-pane").classList.add("hidden");
  $("thread-pane").classList.remove("flex");
  $("sidebar-pane").classList.remove("hidden");
};

$("signout-btn").onclick = async () => {
  if (state.activeChat) clearTyping(state.activeChat.id);
  await presenceClear("online").catch(() => {});
  await signOut();
  showAuth();
};

function notifyTyping() {
  if (!state.activeChat || !state.profile) return;
  const chatId = state.activeChat.id;
  const now = Date.now();
  if (now - state.lastTypingSentAt > 2000) {
    state.lastTypingSentAt = now;
    presenceSet(`typing:${chatId}`, { typing: true, name: state.profile.username }, 5000).catch(() => {});
  }
  clearTimeout(state.typingTimer);
  state.typingTimer = setTimeout(() => clearTyping(chatId), 3000);
}

function clearTyping(chatId = state.activeChat?.id) {
  clearTimeout(state.typingTimer);
  state.lastTypingSentAt = 0;
  if (chatId) presenceClear(`typing:${chatId}`).catch(() => {});
}

$("message-input").onfocus = notifyTyping;
$("message-input").oninput = notifyTyping;
$("message-input").onblur = () => clearTyping();

async function updateUserSuggestions(showAllWhenEmpty = false) {
  const q = normalizeUsername($("user-search-input").value);
  const resBox = $("user-search-results");
  resBox.innerHTML = "";
  if (!q && !showAllWhenEmpty) {
    resBox.classList.add("hidden");
    return;
  }
  if (!state.profilesCache) {
    state.profilesCache = await queryDocs({ collection: "profiles", limit: 100 });
  }
  const matches = state.profilesCache.filter(
    (p) => p.id !== state.user.id && (!q || p.username?.includes(q) || p.displayName?.toLowerCase().includes(q))
  );
  resBox.classList.remove("hidden");
  if (!matches.length) {
    resBox.innerHTML = `<p class="text-xs text-slate-500 px-2 py-1">No users found for @${escapeHtml(q)}</p>`;
    return;
  }
  for (const p of matches.slice(0, 12)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "w-full text-left px-2.5 py-1.5 rounded-lg bg-surface hover:bg-elevated text-xs flex justify-between items-center";
    b.innerHTML = `<span class="text-white font-medium">${escapeHtml(p.displayName || p.username)}</span><span class="text-indigo-400">@${escapeHtml(p.username)}</span>`;
    b.onclick = () => startOrOpenDm(p);
    resBox.appendChild(b);
  }
}

$("user-search-input").onfocus = async () => {
  state.profilesCache = await queryDocs({ collection: "profiles", limit: 100 });
  updateUserSuggestions(true);
};
$("user-search-input").oninput = () => updateUserSuggestions(true);

$("message-form").onsubmit = async (e) => {
  e.preventDefault();
  const input = $("message-input");
  const text = input.value.trim();
  if (!text) return;
  const st = $("composer-status");
  input.disabled = true;
  try {
    clearTyping();
    await sendMessage({ type: "text", text });
    input.value = "";
    st.classList.add("hidden");
  } catch (err) {
    st.textContent = `Send failed: ${err.message}`;
    st.classList.remove("hidden");
  } finally {
    input.disabled = false;
    input.focus();
  }
};

$("attach-btn").onclick = () => $("file-input").click();
$("file-input").onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file || !state.activeChat) return;
  const st = $("composer-status");
  st.textContent = `Uploading ${file.name}...`;
  st.classList.remove("hidden");
  try {
    const safeName = file.name.replace(/[^\w.-]/g, "_");
    const path = `chat-media/${state.user.id}/${Date.now()}_${safeName}`;
    await uploadObject(path, file, file.type);
    const type = file.type.startsWith("image/") ? "image" : file.type.startsWith("audio/") ? "audio" : "file";
    await sendMessage({ type, storagePath: path, fileName: file.name, mimeType: file.type, text: "" });
    st.classList.add("hidden");
  } catch (err) {
    st.textContent = `Upload failed: ${err.message}`;
  } finally {
    e.target.value = "";
  }
};

$("voice-btn").onclick = async () => {
  if (!state.activeChat) return;
  const st = $("composer-status");
  if (state.recorder && state.recorder.state === "recording") {
    state.recorder.stop();
    $("voice-btn").classList.remove("text-rose-400", "border-rose-500");
    return;
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  state.audioChunks = [];
  state.recorder = new MediaRecorder(stream);
  state.recorder.ondataavailable = (ev) => ev.data.size && state.audioChunks.push(ev.data);
  state.recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(state.audioChunks, { type: "audio/webm" });
    st.textContent = "Uploading & transcribing voice note...";
    st.classList.remove("hidden");
    try {
      const path = `chat-media/${state.user.id}/${Date.now()}_voice.webm`;
      await uploadObject(path, blob, "audio/webm");
      let transcript = "";
      try {
        transcript = await transcribeAudio(blob, "voice.webm");
      } catch {}
      await sendMessage({ type: "audio", storagePath: path, fileName: "voice.webm", text: transcript });
    } finally {
      st.classList.add("hidden");
    }
  };
  state.recorder.start();
  $("voice-btn").classList.add("text-rose-400", "border-rose-500");
  st.textContent = "Recording voice note... tap mic again to stop.";
  st.classList.remove("hidden");
};

$("media-link-btn").onclick = async () => {
  if (!state.activeChat) return;
  const url = prompt("Paste a media URL to process via the Phone Media Server:");
  if (!url) return;
  const st = $("composer-status");
  st.textContent = "Extracting media metadata...";
  st.classList.remove("hidden");
  try {
    const info = await extractMediaInfo(url.trim());
    await sendMessage({
      type: "media_link",
      text: info.title || url,
      mediaMeta: { url: url.trim(), title: info.title || url },
    });
  } catch (err) {
    alert(`Media extraction failed: ${err.message}`);
  } finally {
    st.classList.add("hidden");
  }
};

loadSessionAndBoot();
