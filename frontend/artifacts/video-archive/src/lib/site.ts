const rawUrl = (import.meta.env.VITE_SITE_URL || "https://chuglii.in").trim();

/** Normalized canonical origin without a trailing slash. */
export const SITE_URL = rawUrl.replace(/\/+$/, "");

/** Public display brand name (domain-independent). */
export const SITE_NAME = (import.meta.env.VITE_SITE_NAME || "VAULT").trim();
