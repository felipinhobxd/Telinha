// Edge Function "turn" — emite credenciais ICE/TURN para clientes autenticados.
//
// MODO A (R$0, recomendado) — coturn self-hosted: se COTURN_SECRET e COTURN_HOST
//   estiverem definidos, as credenciais são geradas LOCALMENTE (mecanismo REST API
//   do coturn: username = "<exp unix>:<userId>", password = base64(HMAC-SHA1(secret, username)))
//   sem NENHUMA chamada a serviço externo. Ver deploy/coturn/ para subir o servidor.
// MODO M (R$0, sem VPS nem cartão) — Metered Open Relay (TURN público grátis, 20 GB/mês):
//   com METERED_TURN_API (URL completa da REST API de credenciais do dashboard Metered)
//   a função revalida usuário/sala/quota e repassa o array iceServers que a API devolve.
// MODO B — Cloudflare Calls TURN (rtc.live.cloudflare.com), com as chaves da própria
//   conta gratuita do usuário (TURN_KEY_ID + TURN_API_TOKEN; cadastro requer cartão).
// Sem nenhum configurado → 503 { code: 'misconfigured' } e o app cai para STUN-only.
// Precedência quando vários estiverem configurados: A (coturn) → M (Metered) → B (Cloudflare).
//
// Erros são JSON { "error": <msg pt-BR>, "code": <código> }, com code em:
//   unauthorized (401) | forbidden (403) | rate_limited (429) | misconfigured (503) | upstream (502).
//   Rejeições de formato da requisição (400/405/413) mantêm o status original e usam
//   'forbidden' como código genérico — o cliente só precisa diferenciar os cinco casos acima.

export const normOrigin = (v: string) => {
  try {
    return new URL(v).origin.toLowerCase();
  } catch {
    return v.replace(/\/+$/, '').toLowerCase();
  }
};
// Mensagens padrão por código de erro (msg pt-BR + código estruturado).

const ERRORS: Record<number, { code: string; error: string }> = {
  401: { code: 'unauthorized', error: 'Sessão expirada ou inválida. Faça login novamente.' },
  403: { code: 'forbidden', error: 'Acesso negado a esta sala.' },
  429: { code: 'rate_limited', error: 'Limite de emissões de credenciais atingido. Tente novamente em instantes.' },
  503: {
    code: 'misconfigured',
    error:
      'Servidor TURN não configurado. Defina METERED_TURN_API (Metered Open Relay, grátis sem VPS), COTURN_SECRET+COTURN_HOST (coturn self-hosted) ou TURN_KEY_ID+TURN_API_TOKEN (Cloudflare).',
  },
  502: { code: 'upstream', error: 'Provedor TURN indisponível. Tente novamente em instantes.' },
};

type Environment = { get(name: string): string | undefined };

const MAX_REQUEST_BODY_BYTES = 256;
const MAX_ICE_SERVERS = 16;
const MAX_ICE_URLS = 32;

function normalizeSupabaseUrl(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
        parsed.search || parsed.hash || parsed.pathname !== '/') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function isSecureEndpoint(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && !!parsed.hostname && !parsed.username &&
      !parsed.password && !parsed.hash;
  } catch {
    return false;
  }
}

async function readLimitedBody(req: Request): Promise<
  { ok: true; text: string } | { ok: false; reason: 'too_large' | 'invalid_utf8' }
> {
  const reader = req.body?.getReader();
  if (!reader) return { ok: true, text: '' };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > MAX_REQUEST_BODY_BYTES) {
        await reader.cancel();
        return { ok: false, reason: 'too_large' };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, reason: 'invalid_utf8' };
  } finally {
    try { reader.releaseLock(); } catch { /* reader may already be released */ }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
  } catch {
    return { ok: false, reason: 'invalid_utf8' };
  }
}

export function validateIceServers(input: unknown): Array<Record<string, unknown>> | null {
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_ICE_SERVERS) return null;
  const output: Array<Record<string, unknown>> = [];
  let totalUrls = 0;
  for (const item of input) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const server = item as Record<string, unknown>;
    const rawUrls = server.urls;
    const urls = typeof rawUrls === 'string' ? [rawUrls] : rawUrls;
    if (!Array.isArray(urls) || urls.length === 0 || urls.length > MAX_ICE_URLS) return null;
    totalUrls += urls.length;
    if (totalUrls > MAX_ICE_URLS) return null;
    if (urls.some(url => typeof url !== 'string' || url.length > 1024 ||
      !/^(stun|stuns|turn|turns):[^\s]+$/i.test(url))) return null;

    const hasTurn = urls.some(url => /^(turn|turns):/i.test(url as string));
    const username = server.username;
    const credential = server.credential;
    if (username !== undefined && (typeof username !== 'string' || !username ||
      username.length > 512 || /[\u0000-\u001f\u007f]/.test(username))) return null;
    if (credential !== undefined && (typeof credential !== 'string' || !credential ||
      credential.length > 1024 || /[\u0000-\u001f\u007f]/.test(credential))) return null;
    if ((username === undefined) !== (credential === undefined)) return null;
    if (hasTurn && (typeof username !== 'string' || typeof credential !== 'string')) return null;
    if (server.credentialType !== undefined && server.credentialType !== 'password') return null;

    const normalized: Record<string, unknown> = {
      urls: typeof rawUrls === 'string' ? rawUrls : [...urls],
    };
    if (username !== undefined) normalized.username = username;
    if (credential !== undefined) normalized.credential = credential;
    if (server.credentialType !== undefined) normalized.credentialType = 'password';
    output.push(normalized);
  }
  return output;
}

export function createHandler(env: Environment, upstreamFetch: typeof fetch = fetch) {
  const origin = (env.get('SITE_ORIGIN') ?? '').trim();
  const expectedOrigin = normOrigin(origin);
  const headers = {
    'Access-Control-Allow-Origin': expectedOrigin,
    'Access-Control-Allow-Headers': 'authorization, apikey, x-client-info, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Cache-Control': 'no-store', 'Vary': 'Origin'
  };
  return async (req: Request) => {
    const reply = (status: number, data: unknown = {}) => Response.json(data, { status, headers });
    const fail = (status: number, message?: string) => {
      const def = ERRORS[status] ?? ERRORS[403];
      return reply(status, { error: message ?? def.error, code: def.code });
    };
    if (!expectedOrigin || normOrigin(req.headers.get('origin') ?? '') !== expectedOrigin) return fail(403, 'Origem não permitida.');
    if (req.method === 'OPTIONS') return reply(200);
    if (req.method !== 'POST') return fail(405, 'Método não permitido. Use POST.');
    const authorization = req.headers.get('authorization');
    if (!authorization?.startsWith('Bearer ')) return fail(401);
    const url = normalizeSupabaseUrl(env.get('SUPABASE_URL'));
    const anonKey = env.get('SUPABASE_ANON_KEY')?.trim();
    if (!url || !anonKey || /[\r\n]/.test(anonKey)) {
      return fail(503, 'Configuração do Supabase inválida ou incompleta na Edge Function (SUPABASE_URL e SUPABASE_ANON_KEY).');
    }
    const declaredLength = Number(req.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
      return fail(413, 'Corpo da requisição muito grande.');
    }
    const auth = { authorization, apikey: anonKey, 'Content-Type': 'application/json' };
    try {
      // Revalida a identidade no Auth (defesa em profundidade; verify_jwt=true já filtra na plataforma).
      const user = await upstreamFetch(url + '/auth/v1/user', { headers: auth });
      const session = await user.json().catch(() => null);
      if (!user.ok || !session?.id) return fail(401);
      const userId = String(session.id);
      const bodyText = await readLimitedBody(req);
      if (!bodyText.ok) {
        return bodyText.reason === 'too_large'
          ? fail(413, 'Corpo da requisição muito grande.')
          : fail(400, 'Corpo da requisição precisa usar UTF-8 válido.');
      }
      let body: unknown;
      try {
        body = JSON.parse(bodyText.text);
      } catch {
        return fail(400, 'Corpo da requisição inválido: JSON esperado.');
      }
      if (!body || typeof body !== 'object') return fail(400, 'Corpo da requisição inválido: objeto JSON esperado.');
      const { id, generation } = body as { id?: unknown; generation?: unknown };
      if (typeof id !== 'string' || (generation !== undefined && typeof generation !== 'string')) {
        return fail(400, 'Corpo da requisição inválido: "id" (string) é obrigatório.');
      }
      // Valida sala + quota via RPC no banco (mesmas regras de sempre).
      const check = await upstreamFetch(url + '/rest/v1/rpc/telinha_room', {
        method: 'POST', headers: auth, body: JSON.stringify({ op: 'turn', args: { id, generation } })
      });
      const result = await check.json().catch(() => null);
      if (!check.ok) {
        // Compat: exceção do RPC (PostgREST) pode carregar "Limite..." na message — mantém 429.
        // Demais falhas do banco são tratadas como dependência remota (502/upstream).
        if (typeof result?.message === 'string' && result.message.startsWith('Limite')) return fail(429, result.message);
        return fail(502, 'Falha ao validar a sala no banco de dados.');
      }
      if (!result?.allowed) {
        // Compatibilidade: o RPC legado sinaliza limite via message começando com "Limite";
        // RPCs novos podem trazer campo estruturado (rate_limited=true ou code='rate_limited').
        const limited = result?.rate_limited === true || result?.code === 'rate_limited' ||
          (typeof result?.message === 'string' && result.message.startsWith('Limite'));
        return fail(limited ? 429 : 403, typeof result?.message === 'string' && result.message ? result.message : undefined);
      }

      // ---------- MODO A: coturn self-hosted (precedência; 100% local) ----------
      const coturnSecret = env.get('COTURN_SECRET');
      // COTURN_HOST deve ser host ou IP puro ("turn.exemplo.com", "203.0.113.10" ou
      // "2001:db8::1"). Tolerância a colagem de valor completo: remove scheme, prefixo
      // turn(s):, porta padrão e barra final; IPv6 literal ganha colchetes no URI.
      const coturnHost = normalizeCoturnHost(env.get('COTURN_HOST') ?? '');
      if (coturnSecret && coturnHost) {
        if (!isValidCoturnHost(coturnHost)) return fail(503, 'COTURN_HOST precisa ser um hostname, IPv4 ou IPv6 válido.');
        // Credencial efêmera de 10 minutos, igual ao ttl do Modo B.
        const exp = Math.floor(Date.now() / 1000) + 600;
        const username = `${exp}:${userId}`;
        const credential = await turnCredential(coturnSecret, username);
        return reply(200, {
          iceServers: [{
            urls: [`turn:${coturnHost}:3478`, `turns:${coturnHost}:5349`],
            username,
            credential,
          }],
        });
      }

      // ---------- MODO M: Metered Open Relay (TURN público grátis, 20 GB/mês) ----------
      // METERED_TURN_API = URL completa copiada do dashboard Metered (Open Relay → REST API),
      // ex.: https://SEU-APP.metered.live/api/v1/turn/credentials?apiKey=...
      // A resposta já traz os iceServers prontos (array puro ou { iceServers }); a função só
      // revalida usuário/sala/quota (código acima) e repassa — nenhum segredo vai ao frontend.
      const meteredUrl = (env.get('METERED_TURN_API') ?? '').trim();
      if (meteredUrl) {
        if (!isSecureEndpoint(meteredUrl)) return fail(503, 'METERED_TURN_API precisa ser uma URL HTTPS válida.');
        let meteredResponse: Response;
        try {
          meteredResponse = await upstreamFetch(meteredUrl, { signal: AbortSignal.timeout(5000) });
        } catch {
          return fail(502, 'Provedor TURN (Metered Open Relay) inacessível. Tente novamente.');
        }
        if (meteredResponse.status === 429) return fail(429, 'Limite de credenciais do provedor TURN atingido. Tente novamente em instantes.');
        if (!meteredResponse.ok) return fail(502, 'Provedor TURN (Metered) retornou erro ' + meteredResponse.status + '.');
        const meteredData = await meteredResponse.json().catch(() => null);
        const list = Array.isArray(meteredData) ? meteredData : meteredData?.iceServers;
        const iceServers = validateIceServers(list);
        if (!iceServers) return fail(502, 'Resposta inválida do provedor TURN (Metered): servidores ICE malformados.');
        return reply(200, { iceServers });
      }

      // ---------- MODO B: Cloudflare Calls TURN (conta gratuita própria) ----------
      const key = env.get('TURN_KEY_ID');
      const token = env.get('TURN_API_TOKEN');
      if (!key || !token) return fail(503);
      let response: Response;
      try {
        response = await upstreamFetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(key) + '/credentials/generate-ice-servers', {
          method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: 600 }), signal: AbortSignal.timeout(5000)
        });
      } catch {
        return fail(502, 'Provedor TURN (Cloudflare) inacessível. Tente novamente.');
      }
      // 429 do Cloudflare significa limite de credenciais; o cliente trata como indisponibilidade temporária.
      if (response.status === 429) return fail(429, 'Limite de credenciais do provedor TURN atingido. Tente novamente em instantes.');
      if (!response.ok) return fail(502, 'Provedor TURN (Cloudflare) retornou erro ' + response.status + '.');
      const data = await response.json().catch(() => null);
      const iceServers = validateIceServers(data?.iceServers);
      if (!iceServers) return fail(502, 'Resposta inválida do provedor TURN (Cloudflare): servidores ICE malformados.');
      return reply(200, { iceServers });
    } catch {
      return fail(502, 'Falha inesperada ao emitir credenciais. Tente novamente.');
    }
    };
}

if (import.meta.main) Deno.serve(createHandler(Deno.env));

function isValidCoturnHost(host: string): boolean {
  if (!host || host.length > 253 || /[\s/\\?#@]/.test(host)) return false;
  if (host.startsWith('[') && host.endsWith(']')) {
    try { return new URL('http://' + host + '/').hostname.length > 0; } catch { return false; }
  }
  if (host.includes(':')) return false;
  return host.split('.').every(label => label.length > 0 && label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label));
}

export function normalizeCoturnHost(value: string): string {
  let host = value.trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/^turns?:/i, '')
    .replace(/\/+$/, '');
  if (host.startsWith('[')) {
    // "[v6]" ou "[v6]:porta" → mantém só o literal entre colchetes.
    const end = host.indexOf(']');
    return end > 0 ? host.slice(0, end + 1) : host;
  }
  // host:porta (IPv4/nome): remove a porta padrão. IPv6 puro tem vários ':'.
  if (host.split(':').length === 2) host = host.replace(/:(?:3478|5349)$/, '');
  return host.includes(':') ? `[${host}]` : host;
}

// Credencial TURN (password) = base64(HMAC-SHA1(secret, username)) — formato exigido
// pelo mecanismo REST API do coturn (use-auth-secret). O SHA-1 aqui é aceitável:
// é o algoritmo definido pelo próprio coturn e segue seguro dentro de HMAC.
export async function turnCredential(secret: string, username: string): Promise<string> {
  const enc = new TextEncoder();
  try {
    // Caminho principal: WebCrypto (HMAC aceita SHA-1 no Deno/edge runtime).
    const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
    return b64(new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(username))));
  } catch {
    // Fallback manual (RFC 2104/3174), caso o runtime recuse HMAC-SHA1 no WebCrypto.
    return b64(hmacSha1(enc.encode(secret), enc.encode(username)));
  }
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a); out.set(b, a.length);
  return out;
}

// SHA-1 (RFC 3174) — usado apenas pelo fallback manual acima.
function sha1(msg: Uint8Array): Uint8Array {
  const h = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
  const padded = new Uint8Array((((msg.length + 9 + 63) >> 6) << 6));
  padded.set(msg);
  padded[msg.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, msg.length * 8 >>> 0); // bits (32 baixos; mensagens curtas)
  const w = new Int32Array(80);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 80; i++) {
      const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (n << 1) | (n >>> 31);
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
    for (let i = 0; i < 80; i++) {
      let f: number, k: number;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDC; }
      else { f = b ^ c ^ d; k = 0xCA62C1D6; }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
  }
  const out = new Uint8Array(20);
  const odv = new DataView(out.buffer);
  for (let i = 0; i < 5; i++) odv.setUint32(i * 4, h[i] >>> 0);
  return out;
}

// HMAC-SHA1 (RFC 2104).
function hmacSha1(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const k = key.length > 64 ? sha1(key) : key;
  const ipad = new Uint8Array(64), opad = new Uint8Array(64);
  ipad.set(k); opad.set(k);
  for (let i = 0; i < 64; i++) { ipad[i] ^= 0x36; opad[i] ^= 0x5c; }
  return sha1(concat(opad, sha1(concat(ipad, msg))));
}
