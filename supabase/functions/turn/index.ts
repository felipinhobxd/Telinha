const origin = Deno.env.get('SITE_ORIGIN')!;
const headers = {
  'Access-Control-Allow-Origin': origin,
  'Access-Control-Allow-Headers':'authorization, apikey, x-client-info, content-type',
  'Access-Control-Allow-Methods':'POST, OPTIONS', 'Cache-Control':'no-store', 'Vary':'Origin'
};
Deno.serve(async req => {
  const reply = (status:number, data:unknown = {}) => Response.json(data,{status,headers});
  if (!origin || req.headers.get('origin') !== origin) return reply(403);
  if (req.method === 'OPTIONS') return reply(200);
  if (req.method !== 'POST') return reply(405);
  const authorization = req.headers.get('authorization');
  if (!authorization?.startsWith('Bearer ')) return reply(401);
  const url = Deno.env.get('SUPABASE_URL')!;
  const auth = {authorization,apikey:Deno.env.get('SUPABASE_ANON_KEY')!, 'Content-Type':'application/json'};
  try {
    const user = await fetch(url+'/auth/v1/user',{headers:auth});
    if (!user.ok || !(await user.json()).id) return reply(401);
    const text = await req.text();
    if (text.length > 256) return reply(413);
    const {id,generation} = JSON.parse(text);
    if (typeof id !== 'string' || (generation !== undefined && typeof generation !== 'string')) return reply(400);
    const check = await fetch(url+'/rest/v1/rpc/telinha_room',{
      method:'POST',headers:auth,body:JSON.stringify({op:'turn',args:{id,generation}})
    });
    const result = await check.json();
    if (!check.ok || !result.allowed) return reply(result.message?.startsWith('Limite') ? 429 : 403);
    const key = Deno.env.get('TURN_KEY_ID');
    const token = Deno.env.get('TURN_API_TOKEN');
    if (!key || !token) return reply(503);
    const response = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/'+encodeURIComponent(key)+'/credentials/generate-ice-servers',{
      method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({ttl:600}),signal:AbortSignal.timeout(5000)
    });
    // 429 do Cloudflare significa limite de credenciais; o cliente trata como indisponibilidade temporária.
    if (response.status === 429) return reply(429);
    if (!response.ok) return reply(502);
    const {iceServers} = await response.json();
    if (!Array.isArray(iceServers)) return reply(502);
    return reply(200,{iceServers});
  } catch { return reply(400); }
});
