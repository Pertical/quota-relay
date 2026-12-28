/**
 * Recognising a turn that failed because the network did, not the account or the request.
 *
 * Only the error a failed turn reports is ever passed here, never the agent's own text. It stays
 * conservative all the same: a match sends a prompt, so a stop that waiting cannot fix (a login, a
 * blocked region, a bad certificate, a full context) must not match.
 */
import { neverRenews, NOTICE_MAX_CHARS } from "./limit";

/**
 * Socket and DNS error codes that mean the request did not get through, or was cut off. EPIPE is left
 * out: it usually means the local agent process died.
 */
const NETWORK_CODES = [
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
];

const NETWORK_CODE = new RegExp(`\\b(?:${NETWORK_CODES.join("|")})\\b`);

const CONNECTION_PATTERNS = [
  /\bconnection (?:was |has been )?(?:dropped|lost|reset|interrupted|timed out|error)\b/i,
  // Without the prefix, a closed connection can be the one to a local agent process that crashed.
  /^API Error: .*\bconnection (?:was )?closed\b/i,
  /\bsocket (?:connection was closed|disconnected)\b/i,
  /\bthe response stopped arriving\b/i,
  /\bcan(?:'|’)?t reach the API server\b/i,
  /\bunable to connect to (?:the )?API\b/i,
  /\bsocket hang up\b/i,
  /\bstream disconnected before completion\b/i,
  /\berror sending request for url\b/i,
  // Generic wording, so only as the whole reported error: a tool or permission can time out too.
  /^(?:API Error: )?(?:TypeError: )?fetch failed\.?$/i,
  /^(?:API Error: )?request timed out\.?$/i,
];

/** Stops that a retry repeats: they need the user, or a different network. */
const NOT_THE_NETWORK = [/certificate|\bCERT_|SELF_SIGNED|UNABLE_TO_/i, /request blocked/i, /\bOAuth\b|log ?in again/i];

export function isConnectionFailure(message: string, code?: string): boolean {
  const trimmed = message.trim();
  if (trimmed.length > NOTICE_MAX_CHARS) return false;
  if (neverRenews(trimmed) || NOT_THE_NETWORK.some((pattern) => pattern.test(trimmed))) return false;
  // A socket code is the cause even when the wrapper blames something else, as in
  // `Failed to authenticate. API Error: 403 ECONNRESET: The socket connection was closed`.
  if (code && NETWORK_CODES.includes(code.toUpperCase())) return true;
  return NETWORK_CODE.test(trimmed) || CONNECTION_PATTERNS.some((pattern) => pattern.test(trimmed));
}
