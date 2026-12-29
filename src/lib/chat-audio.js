/**
 * Buyer ↔ merchant voice notes.
 * Clients upload `kind=chat-audio`, then send the returned `/uploads/chat-audio/…` URL.
 */

export const CHAT_VOICE_PREVIEW = "Voice message";
export const MAX_CHAT_AUDIO_MS = 60_000;

const CHAT_AUDIO_PATH = /\/uploads\/chat-audio\/[A-Za-z0-9._-]+(?:\?[^#]*)?$/i;

export function parseChatAudio(body = {}) {
  const audioUrl = String(body.audioUrl || "").trim();
  if (!audioUrl) {
    return { audioUrl: null, audioDurationMs: null };
  }
  if (!CHAT_AUDIO_PATH.test(audioUrl) && !audioUrl.includes("/uploads/chat-audio/")) {
    return { error: "Invalid voice message" };
  }
  const rawMs = Number(body.audioDurationMs);
  const audioDurationMs = Number.isFinite(rawMs)
    ? Math.min(MAX_CHAT_AUDIO_MS, Math.max(0, Math.round(rawMs)))
    : null;
  return { audioUrl, audioDurationMs };
}

export function chatPreview({ text, productName, audioUrl } = {}) {
  const body = String(text || "").trim();
  if (body) return body.slice(0, 240);
  const name = String(productName || "").trim();
  if (name) return name.slice(0, 240);
  if (audioUrl) return CHAT_VOICE_PREVIEW;
  return "";
}

export function chatSendHasPayload(v = {}) {
  return (
    Boolean(String(v.text || "").trim()) ||
    Boolean(String(v.productName || "").trim()) ||
    Boolean(String(v.productId || "").trim()) ||
    Boolean(String(v.audioUrl || "").trim())
  );
}
