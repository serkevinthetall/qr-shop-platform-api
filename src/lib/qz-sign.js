/**
 * QZ Tray message signing. Private key stays on the API server.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readEnvOrFile(envValue, envPath) {
  const inline = String(envValue || "").replace(/\\n/g, "\n").trim();
  if (inline) return inline;
  const filePath = String(envPath || "").trim();
  if (!filePath) return "";
  const resolved = path.isAbsolute(filePath) ? filePath : path.join(root, filePath);
  try {
    return fs.readFileSync(resolved, "utf8").trim();
  } catch {
    return "";
  }
}

export function getQzCertificate() {
  return readEnvOrFile(
    process.env.QZ_CERTIFICATE,
    process.env.QZ_CERTIFICATE_PATH,
  );
}

function getQzPrivateKey() {
  return readEnvOrFile(
    process.env.QZ_PRIVATE_KEY,
    process.env.QZ_PRIVATE_KEY_PATH,
  );
}

export function qzSigningReady() {
  return Boolean(getQzCertificate() && getQzPrivateKey());
}

export function signQzRequest(request) {
  const key = getQzPrivateKey();
  if (!key) {
    throw new Error("QZ signing is not configured");
  }
  const signer = crypto.createSign("RSA-SHA512");
  signer.update(String(request || ""), "utf8");
  signer.end();
  return signer.sign(key, "base64");
}
