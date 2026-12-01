/**
 * Sign-in for our own admin page (not a company user, not SuperTokens).
 * PLATFORM_ADMIN_ID and PLATFORM_ADMIN_PASSWORD come from the server's .env; without them the page is off.
 */
import crypto from "node:crypto";

export const MIN_PASSWORD_LENGTH = 12;
const SESSION_MS = 2 * 60 * 60 * 1000;

const credentials = () => {
  const id = process.env.PLATFORM_ADMIN_ID?.trim();
  const password = process.env.PLATFORM_ADMIN_PASSWORD || "";
  return id && password.length >= MIN_PASSWORD_LENGTH ? { id, password } : null;
};

export const isPlatformAdminConfigured = () => credentials() !== null;

// Hashing first gives equal lengths, so the comparison time says nothing about the secret.
const same = (a, b) => {
  const digest = (v) => crypto.createHash("sha256").update(String(v)).digest();
  return crypto.timingSafeEqual(digest(a), digest(b));
};

// Derived from the credentials: changing the password signs everyone out.
const sign = (value, { id, password }) =>
  crypto.createHmac("sha256", crypto.scryptSync(password, `platform-admin:${id}`, 32)).update(value).digest("hex");

export const login = (adminId, password) => {
  const admin = credentials();
  if (!admin) return null;
  const idOk = same(adminId ?? "", admin.id);
  const passwordOk = same(password ?? "", admin.password);
  if (!idOk || !passwordOk) return null;
  const expires = Date.now() + SESSION_MS;
  return { token: `${expires}.${sign(String(expires), admin)}`, expires_at: new Date(expires).toISOString() };
};

export const isValidToken = (token) => {
  const admin = credentials();
  const [expires, signature] = String(token || "").split(".");
  if (!admin || !signature || !(Number(expires) > Date.now())) return false;
  return same(signature, sign(expires, admin));
};
