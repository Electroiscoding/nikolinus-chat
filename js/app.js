import { getMe, signIn, signOut, signUp } from "./services/auth.js";
import { decryptMessagePayload, encryptMessagePayload, ensureIdentityKeypair, exportWrappedIdentityKey, importWrappedIdentityKey } from "./services/crypto.js";
import { addDoc, deleteDoc, getDoc, patchDoc, presenceClear, presenceSet, presenceWatch, putDoc, queryDocs, watchQuery } from "./services/db.js";
import { getSession } from "./services/http.js";
import { extractMediaInfo, getMediaStreamUrl, transcribeAudio } from "./services/media.js";
import { fetchMediaBlobUrl, uploadFileSmart, uploadObject } from "./services/storage.js";

const $ = (id) => document.getElementById(id);
const GROUP_WINDOW_MS = 3 * 60 * 1000;
const URL_REGEX = /(https?:\/\/[^\s<]+)/g;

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
  optimisticMessages: [],
  hasMoreOlder: false,
  loadingMessages: false,
  loadingOlder: false,
  lastOlderFetchAt: 0,
  scrollReason: "NONE",
  scrollAnimId: null,
  lastBottomMsgId: null,
  topObserver: null,
  renderedIds: new Set(),
  replyTo: null,
  editingMsg: null,
  peerPubKey: null,
  decryptedCache: new Map(),
  linkPreviewCache: new Map(),
};

const normalizeUsername = (raw) => raw.trim().toLowerCase().replace(/^@/, "");
const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const draftKey = (chatId) => `nikolinus_draft_${chatId}`;
const readKey = (chatId) => `nikolinus_read_${state.user?.id}_${chatId}`;
const getReadAt = (chatId) => Number(localStorage.getItem(readKey(chatId)) || 0);

function markChatRead(chat) {
  if (!chat || !state.user) return;
  const now = Date.now();
  localStorage.setItem(readKey(chat.id), String(now));
  const peerRead = chat.readBy?.[state.user.id] || 0;
  if (now - peerRead > 3000) {
    patchDoc("chats", chat.id, { readBy: { ...(chat.readBy || {}), [state.user.id]: now } }).catch(() => {});
  }
}

function showAuth() {
  state.stopChatsWatch?.();
  state.stopMessagesWatch?.();
  state.stopTypingWatch?.();
  state.stopOnlineWatch?.();
  state.topObserver?.disconnect();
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
  $("tab-signin").className = `py-2 text-sm font-medium rounded-lg transition ${!isSignup ? "bg-white text-black" : "text-muted hover:text-white"}`;
  $("tab-signup").className = `py-2 text-sm font-medium rounded-lg transition ${isSignup ? "bg-white text-black" : "text-muted hover:text-white"}`;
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
  ensureIdentityKeypair()
    .then(({ pubSpki }) => {
      if (state.profile && state.profile.e2eePub !== pubSpki) {
        state.profile.e2eePub = pubSpki;
        patchDoc("profiles", state.user.id, { e2eePub: pubSpki }).catch(() => {});
      }
    })
    .catch(() => {});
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
  const dot = $("peer-online-dot");
  if (!state.activeChat) {
    dot.classList.add("hidden");
    return;
  }
  const peer = peerInfo(state.activeChat);
  const online = Boolean(state.onlineMembers[peerIdOf(state.activeChat)]);
  dot.classList.remove("hidden");
  dot.className = `w-1.5 h-1.5 rounded-full shrink-0 ${online ? "bg-accent" : "bg-[#404040]"}`;
  $("peer-name").textContent = peer.displayName || peer.username;
  $("peer-handle").textContent = `@${peer.username}${state.peerPubKey ? " · E2EE" : ""}`;
}

function startChatsWatcher() {
  state.stopChatsWatch?.();
  state.stopChatsWatch = watchQuery(
    { collection: "chats", where: [["members", "array-contains", state.user.id]], orderBy: [["updated_at", "desc"]] },
    (chats) => {
      $("connection-status").classList.add("hidden");
      if (state.activeChat) {
        const updated = chats.find((c) => c.id === state.activeChat.id);
        if (updated) {
          const readChanged = JSON.stringify(state.activeChat.readBy || {}) !== JSON.stringify(updated.readBy || {});
          state.activeChat = updated;
          if (readChanged && !state.loadingMessages) {
            state.scrollReason = "NONE";
            renderMessages();
          }
        }
      }
      renderChatList(chats);
    },
    () => {
      $("connection-status").classList.remove("hidden");
    }
  );
}

function renderChatList(chats) {
  state.chats = chats;
  const el = $("chat-list");
  el.innerHTML = "";
  if (!chats.length) {
    el.innerHTML = `<p class="text-xs text-muted px-3 py-4">No conversations yet. Search a @username above.</p>`;
    return;
  }
  for (const chat of chats) {
    const peer = peerInfo(chat);
    const online = Boolean(state.onlineMembers[peerIdOf(chat)]);
    const active = state.activeChat?.id === chat.id;
    const unread = !active && (chat.updated_at || 0) > getReadAt(chat.id) && chat.lastSenderId !== state.user.id;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `w-full text-left px-3 py-2.5 rounded-xl transition border ${
      active
        ? "bg-elevated border-[#222222] border-l-2 border-l-accent"
        : "bg-transparent border-transparent hover:bg-surface"
    }`;
    btn.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <span class="flex items-center gap-2 text-sm ${unread ? "font-semibold text-white" : "font-medium text-white/90"} truncate">
          <span class="w-1.5 h-1.5 rounded-full shrink-0 ${online ? "bg-accent" : "bg-[#404040]"}"></span>
          <span class="truncate">${escapeHtml(peer.displayName || peer.username)}</span>
        </span>
        <span class="flex items-center gap-1.5 shrink-0">
          ${unread ? `<span class="w-2 h-2 rounded-full bg-accent"></span>` : ""}
          <span class="text-[11px] text-muted">@${escapeHtml(peer.username)}</span>
        </span>
      </div>
      <div class="text-xs ${unread ? "text-subtle font-medium" : "text-muted"} truncate mt-0.5 pl-3.5">${escapeHtml(chat.lastMessage || "Start chatting")}</div>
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

function renderSkeleton() {
  const inner = $("messages-inner");
  inner.innerHTML = `
    <div class="space-y-4 py-2 animate-pulse">
      <div class="flex justify-start"><div class="h-10 w-52 rounded-2xl bg-elevated border border-borderline"></div></div>
      <div class="flex justify-end"><div class="h-10 w-44 rounded-2xl bg-elevated border border-borderline"></div></div>
      <div class="flex justify-start"><div class="h-14 w-64 rounded-2xl bg-elevated border border-borderline"></div></div>
      <div class="flex justify-end"><div class="h-10 w-36 rounded-2xl bg-elevated border border-borderline"></div></div>
    </div>
  `;
}

function resizeTextarea() {
  const el = $("message-input");
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
}

function updateSendButton() {
  const hasText = $("message-input").value.trim().length > 0;
  const btn = $("send-btn");
  btn.disabled = !hasText;
  btn.className = `w-8 h-8 rounded-full flex items-center justify-center shrink-0 active:scale-90 transition-all duration-150 ${
    hasText ? "bg-accent text-black hover:opacity-90" : "bg-surface text-muted opacity-60 cursor-default"
  }`;
}

function clearReply() {
  state.replyTo = null;
  state.editingMsg = null;
  $("reply-preview").classList.add("hidden");
  $("reply-preview").classList.remove("flex");
}

function latestMsgById(id, fallback) {
  return normalizeMessages(state.olderMessages, state.latestMessages).find((m) => m.id === id) || fallback;
}

function setReply(msg) {
  const cur = latestMsgById(msg.id, msg);
  state.editingMsg = null;
  state.replyTo = {
    id: cur.id,
    senderUsername: cur.senderUsername || "user",
    text: cur.text || `[${cur.type || "attachment"}]`,
  };
  $("reply-author").textContent = `Replying to @${state.replyTo.senderUsername}`;
  $("reply-snippet").textContent = state.replyTo.text;
  $("reply-preview").classList.remove("hidden");
  $("reply-preview").classList.add("flex");
  $("message-input").focus();
}

function startEditMessage(msg) {
  const cur = latestMsgById(msg.id, msg);
  state.replyTo = null;
  state.editingMsg = cur;
  $("reply-author").textContent = "Editing message";
  $("reply-snippet").textContent = cur.text || "";
  $("reply-preview").classList.remove("hidden");
  $("reply-preview").classList.add("flex");
  const input = $("message-input");
  input.value = cur.text || "";
  resizeTextarea();
  updateSendButton();
  input.focus();
}

async function deleteMessageById(msg) {
  if (!state.activeChat || !msg?.id) return;
  const chatId = state.activeChat.id;
  state.olderMessages = state.olderMessages.filter((m) => m.id !== msg.id);
  state.latestMessages = state.latestMessages.filter((m) => m.id !== msg.id);
  $("messages-inner").querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`)?.remove();
  await deleteDoc(`chats/${chatId}/messages`, msg.id).catch(() => {});
  const remaining = normalizeMessages(state.olderMessages, state.latestMessages);
  const last = remaining[remaining.length - 1];
  await patchDoc("chats", chatId, {
    lastMessage: last ? (last.text || `[${last.type}]`) : "",
    lastSenderId: last ? last.senderId : "",
  }).catch(() => {});
}

async function scrollToMessage(targetId) {
  if (!targetId) return;
  const box = $("messages-box");
  const inner = $("messages-inner");
  let el = inner.querySelector(`[data-msg-id="${CSS.escape(targetId)}"]`);
  let tries = 0;
  while (!el && state.hasMoreOlder && tries < 6) {
    tries++;
    await loadOlderMessages();
    el = inner.querySelector(`[data-msg-id="${CSS.escape(targetId)}"]`);
  }
  if (!el) return;
  const targetTop = Math.max(0, el.offsetTop - Math.floor(box.clientHeight * 0.35));
  box.scrollTo({ top: targetTop, behavior: "smooth" });
  const bubble = el.querySelector('[data-role="bubble"]');
  if (bubble) {
    bubble.classList.add("ring-2", "ring-accent");
    setTimeout(() => bubble.classList.remove("ring-2", "ring-accent"), 1200);
  }
}

function openChat(chat) {
  if (state.activeChat?.id && state.activeChat.id !== chat.id) clearTyping(state.activeChat.id);
  state.activeChat = chat;
  state.olderMessages = [];
  state.latestMessages = [];
  state.optimisticMessages = [];
  state.hasMoreOlder = false;
  state.loadingMessages = true;
  state.loadingOlder = false;
  state.scrollReason = "CHAT_OPEN";
  state.lastBottomMsgId = null;
  state.renderedIds = new Set();
  state.peerPubKey = null;
  $("new-msg-wrap").classList.add("hidden");
  clearReply();
  markChatRead(chat);
  if (state.chats.length) renderChatList(state.chats);

  getDoc("profiles", peerIdOf(chat))
    .then((p) => {
      if (state.activeChat?.id === chat.id && p?.e2eePub) {
        state.peerPubKey = p.e2eePub;
        updatePeerHeader();
        decryptBatch([...state.olderMessages, ...state.latestMessages]);
      }
    })
    .catch(() => {});

  $("sidebar-pane").classList.add("hidden", "md:flex");
  $("thread-pane").classList.remove("hidden");
  $("thread-pane").classList.add("flex");
  $("typing-indicator").classList.add("hidden");
  $("typing-indicator").classList.remove("flex");
  updatePeerHeader();
  $("composer-bar").classList.remove("hidden");

  const box = $("messages-box");
  box.style.opacity = "0.7";
  renderSkeleton();

  const input = $("message-input");
  input.value = localStorage.getItem(draftKey(chat.id)) || "";
  resizeTextarea();
  updateSendButton();
  requestAnimationFrame(() => input.focus());

  state.stopTypingWatch?.();
  state.stopTypingWatch = presenceWatch(`typing:${chat.id}`, (members) => {
    const typers = Object.entries(members || {})
      .filter(([uid, s]) => uid !== state.user.id && s?.typing)
      .map(([, s]) => `@${s.name || "user"}`);
    const el = $("typing-indicator");
    const box = $("messages-box");
    const wasNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 420;
    if (typers.length) {
      $("typing-text").textContent = `${typers.join(", ")} ${typers.length === 1 ? "is" : "are"} typing`;
      el.classList.remove("hidden");
      el.classList.add("flex");
      if (wasNearBottom) box.scrollTop = box.scrollHeight;
    } else {
      el.classList.add("hidden");
      el.classList.remove("flex");
    }
  });

  state.stopMessagesWatch?.();
  state.stopMessagesWatch = watchQuery(
    { collection: `chats/${chat.id}/messages`, orderBy: [["created_at", "asc"]], limit: 50, limitToLast: true },
    (docs) => {
      const firstLoad = state.loadingMessages;
      state.loadingMessages = false;
      box.style.opacity = "1";
      state.latestMessages = docs;
      if (firstLoad && docs.length >= 50) state.hasMoreOlder = true;
      markChatRead(state.activeChat);
      state.scrollReason = firstLoad ? "CHAT_OPEN" : "NEW_MESSAGE";
      renderMessages();
      decryptBatch(docs);
    }
  );
}

async function loadOlderMessages() {
  const now = Date.now();
  if (!state.activeChat || state.loadingOlder || !state.hasMoreOlder || now - state.lastOlderFetchAt < 300) return;
  state.loadingOlder = true;
  state.lastOlderFetchAt = now;
  try {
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
      state.scrollReason = "PREPEND_OLDER";
      renderMessages();
      decryptBatch(older);
    } else {
      $("top-sentinel")?.remove();
    }
  } finally {
    state.loadingOlder = false;
  }
}

function setupTopObserver(sentinel) {
  state.topObserver?.disconnect();
  if (!sentinel) return;
  state.topObserver = new IntersectionObserver(
    (entries) => {
      if (entries[0]?.isIntersecting && state.hasMoreOlder && !state.loadingOlder) {
        loadOlderMessages();
      }
    },
    { root: $("messages-box"), rootMargin: "80px 0px 0px 0px" }
  );
  state.topObserver.observe(sentinel);
}

function renderTextWithLinks(container, text) {
  const parts = String(text).split(URL_REGEX);
  for (const part of parts) {
    if (!part) continue;
    if (/^https?:\/\//.test(part)) {
      const a = document.createElement("a");
      a.href = part;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.className = "text-accent font-medium hover:underline";
      a.textContent = part;
      container.appendChild(a);
    } else {
      container.appendChild(document.createTextNode(part));
    }
  }
}

function attachLinkPreview(bubble, text) {
  const match = String(text).match(/https?:\/\/[^\s<]+/);
  if (!match) return;
  const url = match[0];
  const cached = state.linkPreviewCache.get(url);
  if (cached === null) return;
  const renderCard = (info) => {
    if (!info?.title) return;
    const card = document.createElement("a");
    card.href = url;
    card.target = "_blank";
    card.rel = "noopener noreferrer";
    card.className = "block mt-1.5 bg-surface border border-borderline hover:border-accent/60 rounded-xl px-3 py-2 text-xs transition";
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {}
    card.innerHTML = `
      <div class="text-white font-medium truncate">${escapeHtml(info.title)}</div>
      <div class="text-[11px] text-muted truncate mt-0.5">${escapeHtml(host || url)}</div>
    `;
    bubble.appendChild(card);
  };
  if (cached) {
    renderCard(cached);
    return;
  }
  state.linkPreviewCache.set(url, null);
  extractMediaInfo(url)
    .then((info) => {
      if (info?.title) {
        state.linkPreviewCache.set(url, info);
        renderCard(info);
      }
    })
    .catch(() => {});
}

function attachSwipeReply(row, wrap, m) {
  let startX = 0;
  let startY = 0;
  let shift = 0;
  let swiping = false;
  let indicator = null;

  row.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    shift = 0;
    swiping = false;
    wrap.style.transition = "none";
  }, { passive: true });

  row.addEventListener("touchmove", (e) => {
    if (e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    if (!swiping) {
      if (dx > 8 && Math.abs(dx) > Math.abs(dy) * 1.4) swiping = true;
      else return;
    }
    shift = Math.min(60, Math.max(0, dx * 0.65));
    wrap.style.transform = `translate3d(${shift}px, 0, 0)`;
    if (!indicator) {
      indicator = document.createElement("span");
      indicator.className = "absolute left-0 top-1/2 -translate-y-1/2 text-accent text-sm font-semibold pointer-events-none transition-opacity";
      indicator.textContent = "↩";
      row.appendChild(indicator);
    }
    indicator.style.opacity = String(Math.min(1, shift / 44));
  }, { passive: true });

  const reset = () => {
    if (swiping && shift >= 44) {
      navigator.vibrate?.(12);
      setReply(m);
    }
    wrap.style.transition = "transform 200ms cubic-bezier(0.34, 1.56, 0.64, 1)";
    wrap.style.transform = "translate3d(0, 0, 0)";
    indicator?.remove();
    indicator = null;
    swiping = false;
    shift = 0;
  };
  row.addEventListener("touchend", reset, { passive: true });
  row.addEventListener("touchcancel", reset, { passive: true });
}

function buildMessageRow(m, isFirst, isGrouped, peerReadAt, animate) {
  const box = $("messages-box");
  const mine = m.senderId === state.user.id;
  const row = document.createElement("div");
  row.dataset.msgId = m.id;
  row.style.overflowAnchor = "none";
  const enterCls = animate ? (mine ? "msg-enter-mine" : "msg-enter-peer") : "";
  row.className = `group relative flex flex-col ${mine ? "items-end" : "items-start"} ${
    isFirst ? "" : isGrouped ? "mt-[3px]" : "mt-4"
  } ${enterCls} ${m._optimistic ? "opacity-75 transition-opacity duration-150" : "transition-opacity duration-150"}`;

  const timeStr = new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  if (!isGrouped) {
    const header = document.createElement("div");
    header.className = "flex items-center gap-2 text-[11px] text-muted mb-1 px-1";
    header.innerHTML = `<span>@${escapeHtml(m.senderUsername || "user")}</span><span>${timeStr}</span>`;
    row.appendChild(header);
  }

  const wrap = document.createElement("div");
  wrap.dataset.role = "wrap";
  wrap.className = "relative max-w-[85%] sm:max-w-[78%]";
  attachSwipeReply(row, wrap, m);

  const actions = document.createElement("div");
  actions.className = `opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto flex items-center gap-1 absolute -top-3.5 ${
    mine ? "right-2" : "left-2"
  } z-10 bg-elevated border border-borderline rounded-full px-2 py-0.5 shadow-lg transition-opacity duration-150`;

  const rb = document.createElement("button");
  rb.type = "button";
  rb.title = "Reply";
  rb.className = "px-1 py-0.5 text-[11px] text-subtle hover:text-white transition";
  rb.textContent = "Reply";
  rb.onclick = () => setReply(m);
  actions.appendChild(rb);

  if (mine && !m._optimistic) {
    if (m.type === "text") {
      const eb = document.createElement("button");
      eb.type = "button";
      eb.title = "Edit";
      eb.className = "px-1 py-0.5 text-[11px] text-subtle hover:text-white transition border-l border-borderline pl-1.5";
      eb.textContent = "Edit";
      eb.onclick = () => startEditMessage(m);
      actions.appendChild(eb);
    }
    const db = document.createElement("button");
    db.type = "button";
    db.title = "Delete";
    db.className = "px-1 py-0.5 text-[11px] text-subtle hover:text-accent transition border-l border-borderline pl-1.5";
    db.textContent = "Delete";
    db.onclick = () => deleteMessageById(m);
    actions.appendChild(db);
  }
  wrap.appendChild(actions);

  const bubble = document.createElement("div");
  bubble.dataset.role = "bubble";
  bubble.className = `rounded-2xl px-3.5 py-2 space-y-1.5 transition-shadow duration-300 ${
    mine
      ? `bg-[#1E1610] border border-[#3A2516] text-white ${isGrouped ? "rounded-tr-md" : "rounded-br-sm"}`
      : `bg-elevated border border-borderline text-white ${isGrouped ? "rounded-tl-md" : "rounded-bl-sm"}`
  }`;

  if (m.replyTo) {
    const rq = document.createElement("div");
    rq.className = "border-l-2 border-accent pl-2 py-0.5 text-xs text-subtle cursor-pointer hover:opacity-80 transition";
    rq.innerHTML = `<span class="font-medium text-accent">@${escapeHtml(m.replyTo.senderUsername || "user")}</span> <span class="truncate block">${escapeHtml(m.replyTo.text || "")}</span>`;
    rq.onclick = (e) => {
      e.stopPropagation();
      scrollToMessage(m.replyTo.id);
    };
    bubble.appendChild(rq);
  }

  const hasMedia = Boolean(m.storagePath || m.storageParts?.length);
  if (m.type === "image" && hasMedia) {
    const img = document.createElement("img");
    img.className = "rounded-xl max-h-64 object-cover bg-surface";
    img.alt = m.fileName || "image";
    fetchMediaBlobUrl(m).then((u) => (img.src = u)).catch(() => {});
    bubble.appendChild(img);
  } else if (m.type === "video" && hasMedia) {
    const vWrap = document.createElement("div");
    vWrap.className = "space-y-1.5";
    const status = document.createElement("div");
    status.className = "text-xs text-muted px-1 py-2";
    status.textContent = "Loading video...";
    const video = document.createElement("video");
    video.controls = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.className = "hidden rounded-xl max-h-72 max-w-full bg-surface";
    const loadVideo = () => {
      status.textContent = "Loading video...";
      status.classList.remove("hidden");
      fetchMediaBlobUrl(m)
        .then((u) => {
          video.src = u;
          video.load();
          video.classList.remove("hidden");
          status.classList.add("hidden");
          const dl = document.createElement("a");
          dl.href = u;
          dl.download = m.fileName || "video.mp4";
          dl.className = "inline-block text-[11px] text-accent hover:underline";
          dl.textContent = `Download ${m.fileName || "video"}`;
          vWrap.appendChild(dl);
        })
        .catch((err) => {
          status.innerHTML = `Video load failed (${escapeHtml(err.message)}). <button type="button" class="underline text-accent">Retry</button>`;
          status.querySelector("button").onclick = loadVideo;
        });
    };
    vWrap.append(status, video);
    bubble.appendChild(vWrap);
    loadVideo();
  } else if (m.type === "audio" && hasMedia) {
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.className = "max-w-xs";
    fetchMediaBlobUrl(m).then((u) => (audio.src = u)).catch(() => {});
    bubble.appendChild(audio);
  } else if (m.type === "file" && hasMedia) {
    const link = document.createElement("button");
    link.type = "button";
    link.className = "underline text-xs font-medium text-accent";
    link.textContent = `Download ${m.fileName || "file"}`;
    link.onclick = async () => {
      const u = await fetchMediaBlobUrl(m);
      window.open(u, "_blank");
    };
    bubble.appendChild(link);
  } else if (m.type === "media_link" && m.mediaMeta) {
    const card = document.createElement("div");
    card.className = "bg-surface border border-borderline rounded-xl p-2.5 space-y-2 text-white";
    card.innerHTML = `
      <div class="text-xs font-medium">${escapeHtml(m.mediaMeta.title || m.text)}</div>
      <audio controls preload="none" src="${getMediaStreamUrl(m.mediaMeta.url, "audio")}" class="w-full"></audio>
    `;
    bubble.appendChild(card);
  }

  if (m.text) {
    const p = document.createElement("p");
    p.dataset.role = "msg-text";
    p.className = "msg-text whitespace-pre-wrap";
    renderTextWithLinks(p, m.text);
    bubble.appendChild(p);
    if (m.type !== "media_link") attachLinkPreview(bubble, m.text);
  }

  const footer = document.createElement("div");
  footer.className = "flex items-center justify-end gap-2 text-[10px] text-muted";

  if (isGrouped) {
    const hoverTime = document.createElement("span");
    hoverTime.className = "opacity-0 group-hover:opacity-100 transition-opacity";
    hoverTime.textContent = timeStr;
    footer.appendChild(hoverTime);
  }

  const editedTag = document.createElement("span");
  editedTag.dataset.role = "edited-tag";
  editedTag.className = m.edited ? "text-muted" : "hidden";
  editedTag.textContent = "edited";
  footer.appendChild(editedTag);

  if (mine) {
    const isRead = !m._optimistic && peerReadAt >= (m.created_at || 0);
    const readLabel = document.createElement("span");
    readLabel.dataset.role = "read-label";
    readLabel.className = "text-subtle transition-opacity duration-150";
    readLabel.textContent = m._optimistic ? "sending..." : isRead ? "read" : "";
    footer.appendChild(readLabel);
  }

  if (footer.children.length) bubble.appendChild(footer);
  wrap.appendChild(bubble);
  row.appendChild(wrap);
  return row;
}

const msgTime = (m) => new Date(m.created_at ?? m.createdAt ?? 0).getTime();

async function decryptBatch(msgs) {
  if (!state.activeChat) return;
  const chatId = state.activeChat.id;
  let changed = false;
  for (const m of msgs) {
    if (!m?.e2ee) continue;
    const cacheKey = `${m.id}:${m.e2ee.ct}`;
    if (state.decryptedCache.has(cacheKey)) continue;
    const isMine = m.senderId === state.user.id;
    try {
      const plain = await decryptMessagePayload(m.e2ee, state.peerPubKey, chatId, isMine);
      state.decryptedCache.set(cacheKey, plain);
      changed = true;
    } catch {
      state.decryptedCache.set(cacheKey, { text: "[Encrypted message — key mismatch]" });
      changed = true;
    }
  }
  if (changed && state.activeChat?.id === chatId) {
    state.scrollReason = "NONE";
    renderMessages();
  }
}

function resolveDecrypted(m) {
  if (!m?.e2ee) return m;
  const cached = state.decryptedCache.get(`${m.id}:${m.e2ee.ct}`);
  if (!cached) return { ...m, text: "Decrypting..." };
  return { ...m, text: cached.text ?? m.text, replyTo: cached.replyTo ?? m.replyTo };
}
function normalizeMessages(older, latest, optimistic = []) {
  const byId = new Map();
  const confirmedClientIds = new Set();
  for (const m of [...older, ...latest]) {
    if (m?.id) byId.set(m.id, resolveDecrypted(m));
    if (m?.clientId) confirmedClientIds.add(m.clientId);
  }
  for (const m of optimistic) {
    if (m?.id && !confirmedClientIds.has(m.id) && !byId.has(m.id)) {
      byId.set(m.id, m);
    }
  }
  return Array.from(byId.values()).sort((a, b) => msgTime(a) - msgTime(b));
}

function smoothScrollToBottom(box, duration = 240) {
  if (state.scrollAnimId) cancelAnimationFrame(state.scrollAnimId);
  const start = box.scrollTop;
  const target = box.scrollHeight - box.clientHeight;
  const delta = target - start;
  if (delta <= 2) {
    box.scrollTop = box.scrollHeight;
    return;
  }
  const t0 = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - t0) / duration);
    const eased = 1 - Math.pow(1 - p, 3);
    box.scrollTop = start + (box.scrollHeight - box.clientHeight - start) * eased;
    if (p < 1) {
      state.scrollAnimId = requestAnimationFrame(step);
    } else {
      box.scrollTop = box.scrollHeight;
      state.scrollAnimId = null;
    }
  };
  state.scrollAnimId = requestAnimationFrame(step);
}

function applyScroll(reason, { box, prevHeight, prevTop, isNearBottom, appended, sentByMe, topSentinel }) {
  if (reason === "CHAT_OPEN") {
    if (state.scrollAnimId) cancelAnimationFrame(state.scrollAnimId);
    box.scrollTop = box.scrollHeight;
    $("new-msg-wrap").classList.add("hidden");
    requestAnimationFrame(() => {
      box.scrollTop = box.scrollHeight;
      if (topSentinel) setupTopObserver(topSentinel);
    });
  } else if (reason === "PREPEND_OLDER") {
    if (state.scrollAnimId) cancelAnimationFrame(state.scrollAnimId);
    box.scrollTop = (box.scrollHeight - prevHeight) + prevTop;
    if (topSentinel) setupTopObserver(topSentinel);
  } else if (reason === "NEW_MESSAGE" && appended) {
    if (sentByMe || isNearBottom) {
      requestAnimationFrame(() => smoothScrollToBottom(box));
      $("new-msg-wrap").classList.add("hidden");
    } else {
      $("new-msg-wrap").classList.remove("hidden");
    }
  }
  state.scrollReason = "NONE";
}

function renderMessages() {
  if (state.loadingMessages) return;
  const box = $("messages-box");
  const inner = $("messages-inner");
  const reason = state.scrollReason;
  const prevHeight = box.scrollHeight;
  const prevTop = box.scrollTop;
  const isNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 420;

  const messages = normalizeMessages(state.olderMessages, state.latestMessages, state.optimisticMessages);
  const lastMsg = messages[messages.length - 1] || null;
  const appended = Boolean(lastMsg && state.lastBottomMsgId && lastMsg.id !== state.lastBottomMsgId);
  const sentByMe = Boolean(appended && lastMsg.senderId === state.user.id);
  state.lastBottomMsgId = lastMsg?.id || null;

  if (!messages.length) {
    state.topObserver?.disconnect();
    inner.innerHTML = `<div class="flex-1 flex items-center justify-center text-sm text-muted">Say hello to start the conversation.</div>`;
    state.scrollReason = "NONE";
    return;
  }

  if (reason === "CHAT_OPEN") {
    state.topObserver?.disconnect();
    inner.innerHTML = "";
  } else {
    const placeholder = inner.querySelector(".flex-1.flex.items-center");
    if (placeholder) placeholder.remove();
  }

  let topSentinel = inner.querySelector("#top-sentinel");
  if (state.hasMoreOlder && !topSentinel) {
    topSentinel = document.createElement("div");
    topSentinel.id = "top-sentinel";
    topSentinel.className = "h-2 w-full shrink-0";
    inner.prepend(topSentinel);
  } else if (!state.hasMoreOlder && topSentinel) {
    state.topObserver?.disconnect();
    topSentinel.remove();
    topSentinel = null;
  }

  const peerId = state.activeChat ? peerIdOf(state.activeChat) : null;
  const peerReadAt = (peerId && state.activeChat?.readBy?.[peerId]) || 0;
  const animateNew = reason === "NEW_MESSAGE";
  const firstExisting = inner.querySelector("[data-msg-id]");
  const prependFrag = reason === "PREPEND_OLDER" ? document.createDocumentFragment() : null;

  const activeIds = new Set(messages.map((m) => m.id));
  for (const node of inner.querySelectorAll("[data-msg-id]")) {
    if (!activeIds.has(node.dataset.msgId)) node.remove();
  }

  messages.forEach((m, i) => {
    const prev = i > 0 ? messages[i - 1] : null;
    const isGrouped = Boolean(prev && prev.senderId === m.senderId && msgTime(m) - msgTime(prev) <= GROUP_WINDOW_MS);
    const mine = m.senderId === state.user.id;
    let existing = inner.querySelector(`[data-msg-id="${CSS.escape(m.id)}"]`);
    if (!existing && m.clientId) {
      const optEl = inner.querySelector(`[data-msg-id="${CSS.escape(m.clientId)}"]`);
      if (optEl) {
        optEl.dataset.msgId = m.id;
        state.optimisticMessages = state.optimisticMessages.filter((o) => o.id !== m.clientId);
        if (state.lastBottomMsgId === m.clientId) state.lastBottomMsgId = m.id;
        existing = optEl;
      }
    }

    if (existing) {
      if (!m._optimistic) existing.classList.remove("opacity-75");
      if (m.text !== undefined) {
        const p = existing.querySelector('[data-role="msg-text"]');
        if (p && p.textContent !== m.text) {
          p.innerHTML = "";
          renderTextWithLinks(p, m.text);
        }
      }
      const ed = existing.querySelector('[data-role="edited-tag"]');
      if (ed) ed.className = m.edited ? "text-muted" : "hidden";
      if (mine) {
        const lbl = existing.querySelector('[data-role="read-label"]');
        if (lbl) {
          const isRead = !m._optimistic && peerReadAt >= (m.created_at || 0);
          lbl.textContent = m._optimistic ? "sending..." : isRead ? "read" : "";
        }
      }
      state.renderedIds.add(m.id);
      return;
    }

    const shouldAnimate = animateNew && !state.renderedIds.has(m.id);
    state.renderedIds.add(m.id);
    const row = buildMessageRow(m, i === 0, isGrouped, peerReadAt, shouldAnimate);
    if (prependFrag) prependFrag.appendChild(row);
    else inner.appendChild(row);
  });

  if (prependFrag && prependFrag.childNodes.length) {
    if (firstExisting) inner.insertBefore(prependFrag, firstExisting);
    else inner.appendChild(prependFrag);
  }

  applyScroll(reason, { box, prevHeight, prevTop, isNearBottom, appended, sentByMe, topSentinel });
}

$("new-msg-pill").onclick = () => {
  smoothScrollToBottom($("messages-box"));
  $("new-msg-wrap").classList.add("hidden");
};

$("messages-box").addEventListener("scroll", () => {
  const box = $("messages-box");
  if (box.scrollHeight - box.scrollTop - box.clientHeight < 80) {
    $("new-msg-wrap").classList.add("hidden");
  }
});

async function sendMessage(payload) {
  if (!state.activeChat) return;
  const chatId = state.activeChat.id;
  const body = {
    senderId: state.user.id,
    senderUsername: state.profile.username,
    ...payload,
  };
  if (state.replyTo) {
    body.replyTo = state.replyTo;
    clearReply();
  }
  let encrypted = false;
  if (state.peerPubKey && body.text) {
    body.e2ee = await encryptMessagePayload(
      { text: body.text, replyTo: body.replyTo || null },
      state.peerPubKey,
      chatId
    );
    body.text = "";
    delete body.replyTo;
    encrypted = true;
  }
  const msg = await addDoc(`chats/${chatId}/messages`, body);
  await patchDoc("chats", chatId, {
    lastMessage: encrypted ? "🔒 Encrypted message" : (payload.text || `[${payload.type}]`),
    lastSenderId: state.user.id,
  });
  markChatRead(state.activeChat);
  return msg;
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
      const backup = await exportWrappedIdentityKey(password, res.user.id).catch(() => null);
      if (backup) {
        patchDoc("profiles", res.user.id, { e2eePub: backup.pubSpki, e2eeKeyBackup: backup }).catch(() => {});
      }
      enterWorkspace();
    } else {
      const res = await signIn({ email, password });
      const uid = res?.user?.id;
      if (uid) {
        const prof = await getDoc("profiles", uid).catch(() => null);
        if (prof?.e2eeKeyBackup) {
          await importWrappedIdentityKey(prof.e2eeKeyBackup, password, uid).catch(() => {});
        } else if (prof) {
          const backup = await exportWrappedIdentityKey(password, uid).catch(() => null);
          if (backup) {
            await patchDoc("profiles", uid, { e2eePub: backup.pubSpki, e2eeKeyBackup: backup }).catch(() => {});
          }
        }
      }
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

const msgInput = $("message-input");
msgInput.onfocus = notifyTyping;
msgInput.onblur = () => clearTyping();
msgInput.oninput = () => {
  resizeTextarea();
  updateSendButton();
  if (state.activeChat) {
    localStorage.setItem(draftKey(state.activeChat.id), msgInput.value);
  }
  notifyTyping();
};
msgInput.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("message-form").requestSubmit();
  }
};

$("cancel-reply-btn").onclick = clearReply;

// Global search shortcut: / or Cmd+K / Ctrl+K
document.addEventListener("keydown", (e) => {
  if ($("chat-view").classList.contains("hidden")) return;
  const tag = document.activeElement?.tagName;
  const inField = tag === "INPUT" || tag === "TEXTAREA";
  if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") || (e.key === "/" && !inField)) {
    e.preventDefault();
    $("user-search-input").focus();
  }
});

// + attachment popover
$("plus-btn").onclick = (e) => {
  e.stopPropagation();
  $("attach-menu").classList.toggle("hidden");
};
document.addEventListener("click", (e) => {
  if (!$("attach-menu").contains(e.target) && e.target !== $("plus-btn")) {
    $("attach-menu").classList.add("hidden");
  }
});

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
    resBox.innerHTML = `<p class="text-xs text-muted px-2 py-1">No users found for @${escapeHtml(q)}</p>`;
    return;
  }
  for (const p of matches.slice(0, 12)) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "w-full text-left px-2.5 py-1.5 rounded-lg bg-surface hover:bg-elevated text-xs flex justify-between items-center transition";
    b.innerHTML = `<span class="text-white font-medium">${escapeHtml(p.displayName || p.username)}</span><span class="text-accent">@${escapeHtml(p.username)}</span>`;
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
  const text = msgInput.value.trim();
  if (!text || !state.activeChat) return;
  const st = $("composer-status");
  const chatId = state.activeChat.id;

  if (state.editingMsg) {
    const target = state.editingMsg;
    clearReply();
    msgInput.value = "";
    resizeTextarea();
    updateSendButton();
    msgInput.focus();
    clearTyping(chatId);
    const applyLocalEdit = (list) => list.map((m) => (m.id === target.id ? { ...m, text, edited: true } : m));
    state.olderMessages = applyLocalEdit(state.olderMessages);
    state.latestMessages = applyLocalEdit(state.latestMessages);
    state.scrollReason = "NONE";
    renderMessages();
    try {
      if (state.peerPubKey && target.e2ee) {
        const e2ee = await encryptMessagePayload(
          { text, replyTo: target.replyTo || null },
          state.peerPubKey,
          chatId
        );
        await patchDoc(`chats/${chatId}/messages`, target.id, { text: "", e2ee, edited: true });
      } else {
        await patchDoc(`chats/${chatId}/messages`, target.id, { text, edited: true });
        const all = normalizeMessages(state.olderMessages, state.latestMessages);
        if (all[all.length - 1]?.id === target.id) {
          await patchDoc("chats", chatId, { lastMessage: text }).catch(() => {});
        }
      }
    } catch (err) {
      st.textContent = `Edit failed: ${err.message}`;
      st.classList.remove("hidden");
    }
    return;
  }

  const replySnapshot = state.replyTo ? { ...state.replyTo } : null;
  const tempId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  // Hyper-optimistic: clear input and render tactile bubble at 0ms
  msgInput.value = "";
  localStorage.removeItem(draftKey(chatId));
  resizeTextarea();
  updateSendButton();
  msgInput.focus();
  clearTyping(chatId);
  st.classList.add("hidden");

  const optimistic = {
    id: tempId,
    senderId: state.user.id,
    senderUsername: state.profile.username,
    type: "text",
    text,
    replyTo: replySnapshot,
    created_at: Date.now(),
    _optimistic: true,
  };
  state.optimisticMessages.push(optimistic);
  state.scrollReason = "NEW_MESSAGE";
  renderMessages();

  try {
    const saved = await sendMessage({ type: "text", text, clientId: tempId });
    state.optimisticMessages = state.optimisticMessages.filter((m) => m.id !== tempId);
    const alreadyConfirmed = saved?.id && $("messages-inner").querySelector(`[data-msg-id="${CSS.escape(saved.id)}"]`);
    const optEl = $("messages-inner").querySelector(`[data-msg-id="${CSS.escape(tempId)}"]`);
    if (alreadyConfirmed && optEl && optEl !== alreadyConfirmed) {
      optEl.remove();
    } else if (optEl && saved?.id) {
      optEl.dataset.msgId = saved.id;
      optEl.classList.remove("opacity-75");
      state.renderedIds.add(saved.id);
      if (state.lastBottomMsgId === tempId) state.lastBottomMsgId = saved.id;
      const lbl = optEl.querySelector('[data-role="read-label"]');
      if (lbl) lbl.textContent = "";
    }
  } catch (err) {
    state.optimisticMessages = state.optimisticMessages.filter((m) => m.id !== tempId);
    $("messages-inner").querySelector(`[data-msg-id="${CSS.escape(tempId)}"]`)?.remove();
    msgInput.value = text;
    resizeTextarea();
    updateSendButton();
    st.textContent = `Send failed: ${err.message}`;
    st.classList.remove("hidden");
  }
};

$("attach-btn").onclick = () => {
  $("attach-menu").classList.add("hidden");
  $("file-input").click();
};
$("file-input").onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file || !state.activeChat) return;
  const st = $("composer-status");
  st.textContent = `Uploading ${file.name}...`;
  st.classList.remove("hidden");
  try {
    const safeName = file.name.replace(/[^\w.-]/g, "_");
    const path = `chat-media/${state.user.id}/${Date.now()}_${safeName}`;
    const stored = await uploadFileSmart(path, file, file.type, (part, total) => {
      st.textContent = `Uploading ${file.name} (${part}/${total})...`;
    });
    const type = file.type.startsWith("image/")
      ? "image"
      : file.type.startsWith("video/")
        ? "video"
        : file.type.startsWith("audio/")
          ? "audio"
          : "file";
    await sendMessage({ type, ...stored, fileName: file.name, mimeType: file.type, text: "" });
    st.classList.add("hidden");
  } catch (err) {
    st.textContent = `Upload failed: ${err.message}`;
  } finally {
    e.target.value = "";
  }
};

$("voice-btn").onclick = async () => {
  if (!state.activeChat) return;
  $("attach-menu").classList.add("hidden");
  const st = $("composer-status");
  if (state.recorder && state.recorder.state === "recording") {
    state.recorder.stop();
    $("voice-label").textContent = "Record Voice (STT)";
    $("plus-btn").classList.remove("border-accent", "text-accent");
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
  $("voice-label").textContent = "Stop Recording";
  $("plus-btn").classList.add("border-accent", "text-accent");
  st.textContent = "Recording voice note... open + menu to stop.";
  st.classList.remove("hidden");
};

$("media-link-btn").onclick = async () => {
  if (!state.activeChat) return;
  $("attach-menu").classList.add("hidden");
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
