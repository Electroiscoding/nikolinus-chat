const KEY_STORAGE = "nikolinus_e2ee_keypair_v1";
const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (buf) => {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
};

const unb64 = (str) => {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

let cachedPair = null;

export async function ensureIdentityKeypair() {
  if (cachedPair) return cachedPair;
  const saved = localStorage.getItem(KEY_STORAGE);
  if (saved) {
    try {
      const { privPkcs8, pubSpki } = JSON.parse(saved);
      const privateKey = await crypto.subtle.importKey(
        "pkcs8",
        unb64(privPkcs8),
        { name: "ECDH", namedCurve: "P-256" },
        true,
        ["deriveBits"]
      );
      const publicKey = await crypto.subtle.importKey(
        "spki",
        unb64(pubSpki),
        { name: "ECDH", namedCurve: "P-256" },
        true,
        []
      );
      cachedPair = { privateKey, publicKey, pubSpki };
      return cachedPair;
    } catch {}
  }

  const kp = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"]
  );
  const privPkcs8 = b64(await crypto.subtle.exportKey("pkcs8", kp.privateKey));
  const pubSpki = b64(await crypto.subtle.exportKey("spki", kp.publicKey));
  localStorage.setItem(KEY_STORAGE, JSON.stringify({ privPkcs8, pubSpki }));
  cachedPair = { privateKey: kp.privateKey, publicKey: kp.publicKey, pubSpki };
  return cachedPair;
}

async function deriveWrapKey(password, uid) {
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: enc.encode(`nikolinus-kwk:${uid}`), iterations: 100000, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function exportWrappedIdentityKey(password, uid) {
  await ensureIdentityKeypair();
  const raw = JSON.parse(localStorage.getItem(KEY_STORAGE));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const kwk = await deriveWrapKey(password, uid);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, tagLength: 128 },
    kwk,
    enc.encode(JSON.stringify(raw))
  );
  return { v: 1, iv: b64(iv), ct: b64(ct), pubSpki: raw.pubSpki };
}

export async function importWrappedIdentityKey(backup, password, uid) {
  const kwk = await deriveWrapKey(password, uid);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(backup.iv), tagLength: 128 },
    kwk,
    unb64(backup.ct)
  );
  const parsed = JSON.parse(dec.decode(plainBuf));
  if (!parsed?.privPkcs8 || !parsed?.pubSpki) throw new Error("Invalid key backup");
  localStorage.setItem(KEY_STORAGE, JSON.stringify({ privPkcs8: parsed.privPkcs8, pubSpki: parsed.pubSpki }));
  cachedPair = null;
  return ensureIdentityKeypair();
}

async function deriveAesKey(myPrivateKey, peerPubSpki, saltBytes, chatId) {
  const peerKey = await crypto.subtle.importKey(
    "spki",
    unb64(peerPubSpki),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: peerKey },
    myPrivateKey,
    256
  );
  const hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: saltBytes,
      info: enc.encode(`nikolinus-e2ee-v1:${chatId}`),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptMessagePayload(plaintextObj, peerPubSpki, chatId) {
  const { privateKey, pubSpki } = await ensureIdentityKeypair();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aesKey = await deriveAesKey(privateKey, peerPubSpki, salt, chatId);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(chatId), tagLength: 128 },
    aesKey,
    enc.encode(JSON.stringify(plaintextObj))
  );
  return {
    v: 1,
    iv: b64(iv),
    salt: b64(salt),
    ct: b64(ct),
    senderPub: pubSpki,
  };
}

export async function decryptMessagePayload(e2ee, fallbackPeerPubSpki, chatId, isMine) {
  const { privateKey } = await ensureIdentityKeypair();
  const keyToUse = isMine ? fallbackPeerPubSpki : (e2ee.senderPub || fallbackPeerPubSpki);
  if (!keyToUse) throw new Error("Missing peer public key");
  const aesKey = await deriveAesKey(privateKey, keyToUse, unb64(e2ee.salt), chatId);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: unb64(e2ee.iv), additionalData: enc.encode(chatId), tagLength: 128 },
    aesKey,
    unb64(e2ee.ct)
  );
  return JSON.parse(dec.decode(plainBuf));
}
