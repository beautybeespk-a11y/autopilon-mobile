// Pure output sanitizers for debugMetaToken.js.
//
// The diagnostic promises never to print the access token or app secret,
// but Meta responses can embed them where you least expect: the
// campaigns response carries a `paging.next` URL whose query string
// contains `access_token=...`. Printing that raw JSON leaked a live
// token into a screenshot (Dec 28, 2026). Everything the diagnostic
// prints now goes through these helpers: paging/cursors are stripped,
// only known-safe fields are summarized, and any remaining string is
// scrubbed for exact secret values, credential query params, bearer
// tokens, and Meta-token-shaped values.

const SENSITIVE_KEYS = new Set([
  "paging",
  "cursors",
  "next",
  "previous",
  "access_token",
  "input_token",
  "client_secret",
  "app_secret",
  "appsecret_proof",
  "token",
  "authorization",
]);

const REDACTED = "[redacted]";

export function redactSecrets(value, secrets = []) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (secret) text = text.split(String(secret)).join(REDACTED);
  }
  return text
    // Credential query params in any URL that survives.
    .replace(
      /([?&](?:access_token|input_token|client_secret|app_secret|appsecret_proof|token)=)[^&\s"']+/gi,
      `$1${REDACTED}`
    )
    // App tokens look like "{app-id}|{app-secret}".
    .replace(/\b\d{6,}\|[A-Za-z0-9_-]{8,}\b/g, REDACTED)
    // Bearer credentials.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`)
    // Meta user/page access tokens start with EAA and run long.
    .replace(/\bEAA[A-Za-z0-9_-]{20,}\b/g, REDACTED);
}

export function sanitizeForPrint(value, secrets = []) {
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => sanitizeForPrint(item, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(key.toLowerCase())) continue;
      out[key] = sanitizeForPrint(entry, secrets);
    }
    return out;
  }
  return value;
}

export function safeAccountSummary(data, secrets = []) {
  const source = data && typeof data === "object" ? data : {};
  return sanitizeForPrint(
    {
      id: source.id ?? null,
      name: source.name ?? null,
      account_status: source.account_status ?? null,
    },
    secrets
  );
}

export function safeCampaignSummary(data, secrets = []) {
  const rows = Array.isArray(data?.data) ? data.data : [];
  return rows.map((row) =>
    sanitizeForPrint(
      {
        id: row?.id ?? null,
        name: row?.name ?? null,
        status: row?.status ?? null,
      },
      secrets
    )
  );
}

export function safeErrorSummary(error, secrets = []) {
  const source = error && typeof error === "object" ? error : {};
  return sanitizeForPrint(
    {
      message: source.message ?? "(no message)",
      type: source.type ?? null,
      code: source.code ?? null,
      error_subcode: source.error_subcode ?? null,
      fbtrace_id: source.fbtrace_id ?? null,
    },
    secrets
  );
}
