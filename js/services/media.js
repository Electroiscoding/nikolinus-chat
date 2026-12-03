import { getEndpoints } from "../config.js";

export async function extractMediaInfo(mediaUrl) {
  const res = await fetch(`${getEndpoints().media}/v1/media/info?url=${encodeURIComponent(mediaUrl)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Media info HTTP ${res.status}`);
  return data;
}

export function getMediaStreamUrl(mediaUrl, format = "audio") {
  return `${getEndpoints().media}/v1/media/stream?url=${encodeURIComponent(mediaUrl)}&format=${encodeURIComponent(format)}`;
}

export async function transcribeAudio(audioBlob, filename = "voice.webm") {
  const form = new FormData();
  form.append("file", audioBlob, filename);
  form.append("response_format", "json");
  const res = await fetch(`${getEndpoints().media}/v1/audio/transcriptions`, {
    method: "POST",
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `STT HTTP ${res.status}`);
  return data.text || "";
}

export async function synthesizeSpeech(text, voice = "amy") {
  const res = await fetch(`${getEndpoints().media}/v1/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: text, voice }),
  });
  if (!res.ok) throw new Error(`TTS HTTP ${res.status}`);
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}
