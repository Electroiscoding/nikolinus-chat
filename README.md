# Nikolinus Chat

A standalone, **strictly loosely coupled** real-time chat application built with **HTML, Tailwind CSS, and Vanilla JavaScript**, powered by the **Nikolinus** sovereign backend stack and the **Phone Media Server**.

## Architecture (Strict Loose Coupling)

This frontend contains **zero backend code** and communicates exclusively via standard HTTP/JSON/SSE APIs defined in `js/config.js`:

| Capability | Service | Endpoint Prefix |
| :--- | :--- | :--- |
| **Sign Up / Sign In / JWT Rotation** | Nikolinus Authentication | `/authentication/*` |
| **Usernames (`profiles`), Chats, Messages & SSE Watch** | Nikolinus Database | `/database/*` |
| **Images, Files & Voice Notes** | Nikolinus Storage | `/storage/*` |
| **Whisper STT, Piper Neural TTS, Media Stream** | Phone Media Server | `/v1/audio/*`, `/v1/media/*` |

You can point the app at any compatible gateway URL at runtime via `?api=https://your-gateway` or the in-app **Server** modal.

## Run Locally

```bash
npx serve .
# or
python3 -m http.server 3000
```
