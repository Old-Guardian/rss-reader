import crypto from "node:crypto";
import {
  AGENT_NAME_HINT,
  CALLBACK_HOST,
  CALLBACK_PATH,
  CALLBACK_PORT,
  DYNAMIC_CLIENT_ID,
  FULL_SCOPE,
  REDIRECT_URI,
  RESOURCE,
  sameOrigin,
  validateDiscoveredUrl,
  type PlanEndpoints,
} from "./config";
import {
  LoginError,
  extractOAuthErrorCode,
  extractScopes,
  isTerminalRefreshError,
} from "./errors";

interface DiscoveryDocument {
  issuer: string;
  jwks_uri: string;
  revocation_endpoint: string;
}

interface JsonWebKeyLike extends JsonWebKey {
  kid?: string;
  use?: string;
  alg?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const discoveryCache = new Map<string, DiscoveryDocument>();
const jwksCache = new Map<string, { fetchedAt: number; keys: JsonWebKeyLike[] }>();

export function clearOAuthCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<{ status: number; ok: boolean; text: string; json: unknown }> {
  const response = await fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let json: unknown = null;
  if (text.trim()) {
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = null;
    }
  }
  return { status: response.status, ok: response.ok, text, json };
}

export async function fetchDiscovery(
  endpoints: PlanEndpoints
): Promise<DiscoveryDocument> {
  const cached = discoveryCache.get(endpoints.authBase);
  if (cached) return cached;
  const url = `${endpoints.authBase}/.well-known/openid-configuration`;
  let res: Awaited<ReturnType<typeof fetchJsonWithTimeout>>;
  try {
    res = await fetchJsonWithTimeout(
      url,
      { headers: { Accept: "application/json" } },
      15_000
    );
  } catch {
    throw new LoginError(
      "temporary",
      "Could not reach the ChatGPT sign-in service. Check your connection and try again."
    );
  }
  if (!res.ok || !isRecord(res.json)) {
    throw new LoginError(
      "temporary",
      "Could not load the ChatGPT sign-in configuration. Try again later."
    );
  }
  const doc = res.json;
  const issuer = typeof doc.issuer === "string" ? doc.issuer : "";
  const jwksUri = typeof doc.jwks_uri === "string" ? doc.jwks_uri : "";
  const revocation =
    typeof doc.revocation_endpoint === "string" ? doc.revocation_endpoint : "";
  if (!issuer || !jwksUri || !revocation) {
    throw new LoginError(
      "temporary",
      "The ChatGPT sign-in configuration is incomplete. Try again later."
    );
  }
  if (!sameOrigin(issuer, endpoints.authBase)) {
    throw new LoginError(
      "temporary",
      "The ChatGPT sign-in configuration did not match the sign-in host."
    );
  }
  let validatedJwks: string;
  let validatedRevocation: string;
  try {
    validatedJwks = validateDiscoveredUrl(jwksUri, endpoints.authBase, "jwks_uri");
    validatedRevocation = validateDiscoveredUrl(
      revocation,
      endpoints.authBase,
      "revocation_endpoint"
    );
  } catch {
    throw new LoginError(
      "temporary",
      "The ChatGPT sign-in configuration contained an unexpected endpoint."
    );
  }
  const validated: DiscoveryDocument = {
    issuer,
    jwks_uri: validatedJwks,
    revocation_endpoint: validatedRevocation,
  };
  discoveryCache.set(endpoints.authBase, validated);
  return validated;
}

async function fetchJwks(
  jwksUri: string,
  forceRefresh = false
): Promise<JsonWebKeyLike[]> {
  const cached = jwksCache.get(jwksUri);
  if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 5 * 60 * 1000) {
    return cached.keys;
  }
  let res: Awaited<ReturnType<typeof fetchJsonWithTimeout>>;
  try {
    res = await fetchJsonWithTimeout(
      jwksUri,
      { headers: { Accept: "application/json" } },
      15_000
    );
  } catch {
    throw new LoginError(
      "id_token",
      "Could not fetch the ChatGPT signing keys. Try signing in again."
    );
  }
  if (!res.ok || !isRecord(res.json) || !Array.isArray(res.json.keys)) {
    throw new LoginError(
      "id_token",
      "Could not fetch the ChatGPT signing keys. Try signing in again."
    );
  }
  const keys = res.json.keys.filter((k): k is JsonWebKeyLike => isRecord(k));
  if (keys.length === 0) {
    throw new LoginError(
      "id_token",
      "The ChatGPT signing keys were empty. Try signing in again."
    );
  }
  jwksCache.set(jwksUri, { fetchedAt: Date.now(), keys });
  return keys;
}

function decodeJwtPart(part: string): unknown {
  const text = Buffer.from(part, "base64url").toString("utf8");
  return JSON.parse(text) as unknown;
}

function verifyJwtSignature(
  alg: string,
  jwk: JsonWebKeyLike,
  signingInput: string,
  signature: Buffer
): boolean {
  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return false;
  }
  const data = Buffer.from(signingInput, "utf8");
  if (alg === "RS256" || alg === "RS384" || alg === "RS512") {
    const hash = alg === "RS256" ? "sha256" : alg === "RS384" ? "sha384" : "sha512";
    try {
      return crypto.verify(hash, data, publicKey, signature);
    } catch {
      return false;
    }
  }
  if (alg === "ES256" || alg === "ES384" || alg === "ES512") {
    const hash = alg === "ES256" ? "sha256" : alg === "ES384" ? "sha384" : "sha512";
    try {
      return crypto.verify(
        hash,
        data,
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        signature
      );
    } catch {
      return false;
    }
  }
  return false;
}

export interface IdTokenClaims {
  issuer: string;
  subject: string;
  audience: string;
  expiresAt: number;
  nonce: string;
}

export async function validateIdToken(opts: {
  idToken: string;
  discovery: DiscoveryDocument;
  expectedAudience: string;
  expectedNonce: string;
}): Promise<IdTokenClaims> {
  const parts = opts.idToken.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new LoginError("id_token", "The sign-in response could not be verified.");
  }
  let header: unknown;
  let payload: unknown;
  try {
    header = decodeJwtPart(parts[0]);
    payload = decodeJwtPart(parts[1]);
  } catch {
    throw new LoginError("id_token", "The sign-in response could not be decoded.");
  }
  if (!isRecord(header) || !isRecord(payload)) {
    throw new LoginError("id_token", "The sign-in response was invalid.");
  }
  const alg = typeof header.alg === "string" ? header.alg : "";
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  if (!alg || alg === "none") {
    throw new LoginError(
      "id_token",
      "The sign-in response used an unsupported signature."
    );
  }
  const matchesHeader = (key: JsonWebKeyLike): boolean => {
    if (kid && key.kid !== kid) return false;
    if (key.use && key.use !== "sig") return false;
    if (alg.startsWith("RS")) return key.kty === "RSA";
    if (alg.startsWith("ES")) return key.kty === "EC";
    return false;
  };
  let candidates = (await fetchJwks(opts.discovery.jwks_uri)).filter(matchesHeader);
  if (candidates.length === 0) {
    // The signing keys may have rotated since they were cached.
    candidates = (await fetchJwks(opts.discovery.jwks_uri, true)).filter(matchesHeader);
  }
  if (candidates.length === 0) {
    throw new LoginError(
      "id_token",
      "The sign-in response signing key was not found."
    );
  }
  let signature: Buffer;
  try {
    signature = Buffer.from(parts[2], "base64url");
  } catch {
    throw new LoginError(
      "id_token",
      "The sign-in response signature was malformed."
    );
  }
  const signingInput = `${parts[0]}.${parts[1]}`;
  if (
    !candidates.some((key) =>
      verifyJwtSignature(alg, key, signingInput, signature)
    )
  ) {
    throw new LoginError(
      "id_token",
      "The sign-in response signature could not be verified."
    );
  }

  const iss = typeof payload.iss === "string" ? payload.iss : "";
  if (iss !== opts.discovery.issuer) {
    throw new LoginError("id_token", "The sign-in response came from an unexpected issuer.");
  }
  const audRaw = payload.aud;
  const audOk =
    typeof audRaw === "string"
      ? audRaw === opts.expectedAudience
      : Array.isArray(audRaw) &&
        audRaw.some((a) => typeof a === "string" && a === opts.expectedAudience);
  if (!audOk) {
    throw new LoginError(
      "id_token",
      "The sign-in response was issued for a different application."
    );
  }
  const exp = payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    throw new LoginError("id_token", "The sign-in response had no expiry.");
  }
  if (Date.now() / 1000 >= exp) {
    throw new LoginError("id_token", "The sign-in response has expired. Start again.");
  }
  const nonce = typeof payload.nonce === "string" ? payload.nonce : "";
  if (nonce !== opts.expectedNonce) {
    throw new LoginError(
      "id_token",
      "The sign-in response did not match this sign-in attempt (nonce mismatch). Start again."
    );
  }
  const sub = typeof payload.sub === "string" ? payload.sub : "";
  if (!sub) {
    throw new LoginError("id_token", "The sign-in response had no account identifier.");
  }
  return {
    issuer: iss,
    subject: sub,
    audience: typeof audRaw === "string" ? audRaw : opts.expectedAudience,
    expiresAt: exp * 1000,
    nonce,
  };
}

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto
    .createHash("sha256")
    .update(verifier, "ascii")
    .digest("base64url");
  return { verifier, challenge };
}

export function randomState(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function buildAuthorizeUrl(opts: {
  endpoints: PlanEndpoints;
  clientId?: string | null;
  idToken?: string | null;
  hostId: string;
  state: string;
  nonce: string;
  challenge: string;
  reauth: boolean;
}): string {
  const url = new URL(`${opts.endpoints.authBase}/api/accounts/authorize`);
  const params = url.searchParams;
  if (opts.reauth && opts.clientId) {
    params.set("client_id", opts.clientId);
    if (opts.idToken) params.set("id_token_hint", opts.idToken);
  } else {
    params.set("client_id", DYNAMIC_CLIENT_ID);
    params.set("agent_name_hint", AGENT_NAME_HINT);
  }
  params.set("ext_agent_host_id", opts.hostId);
  params.set("response_type", "code");
  params.set("redirect_uri", REDIRECT_URI);
  params.set("scope", FULL_SCOPE);
  params.set("resource", RESOURCE);
  params.set("state", opts.state);
  params.set("nonce", opts.nonce);
  params.set("code_challenge_method", "S256");
  params.set("code_challenge", opts.challenge);
  return url.toString();
}

interface TokenResponseBody {
  access_token: string;
  refresh_token: string;
  id_token: string;
  token_type: string;
  expires_in: number;
  scopes: string[];
}

function finitePositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

async function postTokenForm(
  endpoints: PlanEndpoints,
  form: Record<string, string>,
  timeoutMs: number
): Promise<{ status: number; ok: boolean; json: unknown }> {
  const url = `${endpoints.authBase}/api/accounts/oauth/token`;
  const res = await fetchJsonWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(form).toString(),
    },
    timeoutMs
  );
  return { status: res.status, ok: res.ok, json: res.json };
}

export async function exchangeAuthorizationCode(opts: {
  endpoints: PlanEndpoints;
  clientId: string;
  code: string;
  verifier: string;
  redirectUri: string;
  callbackScope?: string;
  timeoutMs?: number;
}): Promise<TokenResponseBody> {
  let res: Awaited<ReturnType<typeof postTokenForm>>;
  try {
    res = await postTokenForm(
      opts.endpoints,
      {
        grant_type: "authorization_code",
        client_id: opts.clientId,
        code: opts.code,
        code_verifier: opts.verifier,
        redirect_uri: opts.redirectUri,
        resource: RESOURCE,
      },
      opts.timeoutMs ?? 20_000
    );
  } catch {
    throw new LoginError(
      "token_exchange",
      "Could not reach the ChatGPT token service. Start sign-in again."
    );
  }
  if (!res.ok) {
    const code = extractOAuthErrorCode(res.json);
    if (code === "invalid_grant") {
      throw new LoginError(
        "token_exchange",
        "This sign-in link is no longer valid. Start sign-in again."
      );
    }
    throw new LoginError(
      "token_exchange",
      "Could not finish sign-in with ChatGPT. Start sign-in again."
    );
  }
  if (!isRecord(res.json)) {
    throw new LoginError(
      "token_exchange",
      "The ChatGPT token service returned an invalid response. Start sign-in again."
    );
  }
  const body = res.json;
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  const idToken = typeof body.id_token === "string" ? body.id_token : "";
  if (!accessToken || !refreshToken || !idToken) {
    throw new LoginError(
      "token_exchange",
      "The ChatGPT token response was incomplete. Start sign-in again."
    );
  }
  let scopes = extractScopes(body);
  if (scopes.length === 0 && opts.callbackScope) {
    scopes = opts.callbackScope.split(/\s+/).filter(Boolean);
  }
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    id_token: idToken,
    token_type: typeof body.token_type === "string" ? body.token_type : "Bearer",
    expires_in: finitePositiveNumber(body.expires_in, 3600),
    scopes,
  };
}

export type RefreshOutcome =
  | {
      kind: "ok";
      accessToken: string;
      refreshToken: string;
      idToken: string | null;
      expiresIn: number;
      tokenType: string | null;
      scopes: string[];
    }
  | { kind: "terminal"; code: string }
  | { kind: "keep"; code?: string; status?: number };

export async function refreshTokens(opts: {
  endpoints: PlanEndpoints;
  clientId: string;
  refreshToken: string;
  timeoutMs?: number;
}): Promise<RefreshOutcome> {
  let res: { status: number; ok: boolean; json: unknown };
  try {
    res = await postTokenForm(
      opts.endpoints,
      {
        grant_type: "refresh_token",
        client_id: opts.clientId,
        refresh_token: opts.refreshToken,
        resource: RESOURCE,
      },
      opts.timeoutMs ?? 8_000
    );
  } catch {
    return { kind: "keep" };
  }
  if (!res.ok) {
    const code = extractOAuthErrorCode(res.json);
    if (isTerminalRefreshError(code)) {
      return { kind: "terminal", code: code! };
    }
    return { kind: "keep", code, status: res.status };
  }
  if (!isRecord(res.json)) return { kind: "keep" };
  const body = res.json;
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  if (!accessToken || !refreshToken) return { kind: "keep" };
  return {
    kind: "ok",
    accessToken,
    refreshToken,
    idToken:
      typeof body.id_token === "string" && body.id_token.length > 0
        ? body.id_token
        : null,
    expiresIn: finitePositiveNumber(body.expires_in, 3600),
    tokenType: typeof body.token_type === "string" ? body.token_type : null,
    scopes: extractScopes(body),
  };
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RevocationResult {
  confirmed: boolean;
  detail?: string;
}

export async function revokeRefreshToken(opts: {
  endpoints: PlanEndpoints;
  clientId: string;
  refreshToken: string;
  timeoutMs?: number;
}): Promise<RevocationResult> {
  let discovery: DiscoveryDocument;
  try {
    discovery = await fetchDiscovery(opts.endpoints);
  } catch {
    return { confirmed: false, detail: "could not load the revocation endpoint" };
  }
  const delays = [0, 250, 750];
  let lastFailure = "revocation was not confirmed";
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    if (delays[attempt] > 0) await sleep(delays[attempt]);
    try {
      const res = await fetchJsonWithTimeout(
        discovery.revocation_endpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: new URLSearchParams({
            token: opts.refreshToken,
            token_type_hint: "refresh_token",
            client_id: opts.clientId,
          }).toString(),
        },
        opts.timeoutMs ?? 10_000
      );
      if (res.status === 200 || res.status === 204) {
        return { confirmed: true };
      }
      lastFailure = `revocation returned HTTP ${res.status}`;
      if (res.status < 500) break;
    } catch {
      lastFailure = "the revocation request failed";
    }
  }
  return { confirmed: false, detail: lastFailure };
}

export interface ParsedCallback {
  state: string;
  code: string | null;
  error: string | null;
  clientId: string | null;
  scope: string | null;
}

/**
 * Parse the pasted callback URL strictly: only the fixed loopback redirect
 * URI scheme/host/port/path are accepted. The URL is never fetched.
 */
export function parseCallbackUrl(raw: string): ParsedCallback {
  const input = raw.trim();
  if (!input || input.length > 8192) {
    throw new LoginError(
      "invalid_callback",
      "Paste the full URL from the browser address bar after signing in."
    );
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new LoginError(
      "invalid_callback",
      "That is not a valid URL. Paste the full address that starts with http://127.0.0.1:1455/auth/callback?"
    );
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== CALLBACK_HOST ||
    url.port !== CALLBACK_PORT ||
    url.pathname !== CALLBACK_PATH ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new LoginError(
      "invalid_callback",
      "That is not the ChatGPT sign-in callback URL. Paste the full address that starts with http://127.0.0.1:1455/auth/callback?"
    );
  }
  const params = url.searchParams;
  const state = params.get("state") ?? "";
  if (!state) {
    throw new LoginError(
      "invalid_callback",
      "The pasted URL is missing its sign-in state. Copy the whole URL from the address bar."
    );
  }
  return {
    state,
    code: params.get("code"),
    error: params.get("error"),
    clientId: params.get("client_id"),
    scope: params.get("scope"),
  };
}

export function statesMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function safeOAuthErrorCode(code: string | null): string {
  return code && /^[a-z0-9_]{1,64}$/i.test(code) ? code : "oauth_error";
}
