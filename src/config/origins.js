// Single source of truth for which frontend origins may talk to this API.
// Used by both the CORS middleware (app.js) and SuperTokens' appInfo.origin
// (supertokens.js), so the two can never disagree.

const STATIC_ORIGINS = [
  "http://localhost:5173",
  "http://100.117.199.124:5173",
  "http://192.168.0.10:5173",
  "http://100.91.212.45:5173", // add every Tailscale IP you test from
  "http://103.215.115.12:5173",
  "http://100.117.140.105:5173",
  "http://100.99.107.78:5173",
  "http://100.109.77.94:5173",
  "http://192.168.0.9:5173",
];

const normalise = (url) => url.trim().replace(/\/+$/, "");

// FRONTEND_URL may be a single URL or a comma-separated list.
export const frontendUrls = (process.env.FRONTEND_URL || "")
  .split(",")
  .map(normalise)
  .filter(Boolean);

export const allowedOrigins = [...new Set([...frontendUrls, ...STATIC_ORIGINS.map(normalise)])];

// Default used when there is no request origin (e.g. invite emails sent
// from a background flow) or the origin is not in the allow-list.
export const defaultOrigin = frontendUrls[0] || allowedOrigins[0];
