import {
  createHandler, normalizeCoturnHost, turnCredential, validateIceServers
} from './index.ts';

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function equal<T>(actual: T, expected: T, message: string) {
  if (actual !== expected) throw new Error(message + ': esperado ' + String(expected) + ', recebido ' + String(actual));
}
function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {status,headers:{'content-type':'application/json'}});
}
const baseEnv: Record<string,string> = {
  SITE_ORIGIN: 'https://app.example/',
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_ANON_KEY: 'anon-test-key',
};
function env(extra: Record<string,string> = {}) {
  const values={...baseEnv,...extra};
  return {get:(name:string)=>values[name]};
}
function mock(options: {
  authStatus?:number, authBody?:unknown, rpcStatus?:number, rpcBody?:unknown,
  provider?:(url:string,init?:RequestInit)=>Promise<Response>
} = {}) {
  const calls:Array<{url:string,init?:RequestInit}>=[];
  const fetcher=async (input:RequestInfo|URL,init?:RequestInit):Promise<Response>=>{
    const url=String(input);
    calls.push({url,init});
    if(url.endsWith('/auth/v1/user')) return json(options.authBody===undefined?{id:'user-123'}:options.authBody,options.authStatus??200);
    if(url.endsWith('/rest/v1/rpc/telinha_room')) return json(options.rpcBody===undefined?{allowed:true}:options.rpcBody,options.rpcStatus??200);
    if(options.provider) return options.provider(url,init);
    return json({error:'unexpected upstream'},404);
  };
  return {fetcher,calls};
}
function request(body: string | undefined = JSON.stringify({id:'room-id',generation:'seat-id'}), options: {
  method?:string,origin?:string|null,authorization?:string|null
} = {}) {
  const method=options.method??'POST';
  const headers=new Headers();
  if(options.origin!==null) headers.set('origin',options.origin??'https://app.example');
  if(options.authorization!==null) headers.set('authorization',options.authorization??'Bearer access-token');
  if(body!==undefined) headers.set('content-type','application/json');
  return new Request('https://edge.example/turn',{method,headers,body:method==='GET'||method==='OPTIONS'?undefined:body});
}
async function run(extra:Record<string,string>, fake:ReturnType<typeof mock>, req=request()) {
  const handler=createHandler(env(extra),fake.fetcher);
  return handler(req);
}

Deno.test('normaliza hostname, porta TURN, URL completa e IPv6',()=>{
  equal(normalizeCoturnHost('turn.example.com:3478'),'turn.example.com','hostname com porta padrão');
  equal(normalizeCoturnHost('turns://turn.example.com:5349/'),'turn.example.com','URL turns');
  equal(normalizeCoturnHost('2001:db8::1'),'[2001:db8::1]','IPv6 sem colchetes');
  equal(normalizeCoturnHost('[2001:db8::1]:5349'),'[2001:db8::1]','IPv6 com colchetes e porta');
});

Deno.test('credencial TURN corresponde ao vetor RFC HMAC-SHA1 conhecido',async()=>{
  const value=await turnCredential('Jefe','what do ya want for nothing?');
  equal(value,'7/zfauXrL6LSdBbV8YTfnCWafHk=','HMAC-SHA1 precisa seguir o formato REST do coturn');
});

Deno.test('recusa origem inesperada e origem configurada vazia sem chamar dependências',async()=>{
  const fake=mock();
  const handler=createHandler(env(),fake.fetcher);
  const denied=await handler(request(undefined,{origin:'https://evil.example'}));
  equal(denied.status,403,'origem incorreta');
  equal(fake.calls.length,0,'não deve consultar Auth');
  const missing=createHandler(env({SITE_ORIGIN:''}),fake.fetcher);
  equal((await missing(request())).status,403,'origem esperada vazia');
});

Deno.test('responde preflight CORS sem exigir sessão',async()=>{
  const fake=mock();
  const response=await createHandler(env(),fake.fetcher)(request(undefined,{method:'OPTIONS'}));
  equal(response.status,200,'OPTIONS');
  equal(response.headers.get('access-control-allow-origin'),'https://app.example','CORS');
  check((response.headers.get('access-control-allow-methods')??'').includes('POST'),'métodos CORS');
  equal(fake.calls.length,0,'preflight não consulta upstream');
});

Deno.test('rejeita método não permitido e bearer ausente',async()=>{
  const fake=mock();
  const handler=createHandler(env(),fake.fetcher);
  equal((await handler(request(undefined,{method:'GET'}))).status,405,'GET');
  const noAuth=await handler(request(undefined,{authorization:null}));
  equal(noAuth.status,401,'Bearer ausente');
  equal(fake.calls.length,0,'sem auth não pode consultar Supabase');
});

Deno.test('revalida o token no Auth antes de consultar sala',async()=>{
  const fake=mock({authStatus:401,authBody:{message:'invalid token'}});
  const response=await run({},fake);
  equal(response.status,401,'sessão inválida');
  equal(fake.calls.length,1,'RPC não pode ser chamada com sessão inválida');
  check(fake.calls[0].url.endsWith('/auth/v1/user'),'a primeira chamada deve validar o token');
});

Deno.test('rejeita configuração Supabase ausente, insegura ou com caminho antes de chamar Auth',async()=>{
  const cases=[
    {SUPABASE_URL:'',SUPABASE_ANON_KEY:'anon'},
    {SUPABASE_URL:'http://project.supabase.co',SUPABASE_ANON_KEY:'anon'},
    {SUPABASE_URL:'https://user:pass@project.supabase.co',SUPABASE_ANON_KEY:'anon'},
    {SUPABASE_URL:'https://project.supabase.co/path',SUPABASE_ANON_KEY:'anon'},
    {SUPABASE_URL:'https://project.supabase.co?token=x',SUPABASE_ANON_KEY:'anon'},
    {SUPABASE_URL:'https://project.supabase.co',SUPABASE_ANON_KEY:''},
  ];
  for(const values of cases) {
    const fake=mock();
    const response=await createHandler(env(values),fake.fetcher)(request());
    equal(response.status,503,'configuração inválida deve gerar 503');
    equal((await response.json()).code,'misconfigured','código da configuração');
    equal(fake.calls.length,0,'não pode chamar Auth com configuração inválida');
  }
});

Deno.test('valida JSON, tipos, campos obrigatórios e limite de 256 bytes',async()=>{
  const bodies=['{','null','[]',JSON.stringify({id:4}),JSON.stringify({id:'room',generation:4})];
  for(const body of bodies) {
    const fake=mock();
    const response=await run({},fake,request(body));
    equal(response.status,400,'payload malformado: '+body);
    equal(fake.calls.filter(call=>call.url.includes('/rpc/')).length,0,'payload inválido não alcança RPC');
  }
  const tooLarge=mock();
  const large=await run({},tooLarge,request('x'.repeat(257)));
  equal(large.status,413,'payload excedente');
  const multibyte=mock();
  const oversizedUtf8=await run({},multibyte,request(JSON.stringify({id:'é'.repeat(130)})));
  equal(oversizedUtf8.status,413,'limite deve contar bytes UTF-8, não unidades UTF-16');
});

Deno.test('mapeia negação e todos os formatos de rate limit do RPC',async()=>{
  for(const result of [
    {status:200,body:{allowed:false,message:'Sala não autorizada'} ,expected:403},
    {status:200,body:{allowed:false,rate_limited:true},expected:429},
    {status:200,body:{allowed:false,code:'rate_limited'},expected:429},
    {status:200,body:{allowed:false,message:'Limite atingido'},expected:429},
    {status:429,body:{message:'Limite atingido'},expected:429},
  ]) {
    const fake=mock({rpcStatus:result.status,rpcBody:result.body});
    const response=await run({},fake);
    equal(response.status,result.expected,'mapeamento de resposta RPC');
  }
});

Deno.test('falha do banco não é confundida com sala não autorizada',async()=>{
  const fake=mock({rpcStatus:500,rpcBody:{message:'database unavailable'}});
  const response=await run({},fake);
  equal(response.status,502,'erro do PostgREST');
});

Deno.test('coturn local gera credencial efêmera e tem precedência sobre Metered/Cloudflare',async()=>{
  const fake=mock({provider:async()=>{throw new Error('provedor externo não deveria ser chamado');}});
  const response=await run({COTURN_SECRET:'secret',COTURN_HOST:'turn.example.com:3478',METERED_TURN_API:'https://metered.example/creds',TURN_KEY_ID:'key',TURN_API_TOKEN:'token'},fake);
  equal(response.status,200,'coturn');
  const payload=await response.json();
  const server=payload.iceServers[0];
  check(server.urls.includes('turn:turn.example.com:3478'),'URL TURN UDP');
  check(server.urls.includes('turns:turn.example.com:5349'),'URL TURN TLS');
  check(server.username.endsWith(':user-123'),'username vinculado ao UID autenticado');
  const expiry=Number(server.username.split(':')[0]);
  check(expiry>=Math.floor(Date.now()/1000)+599&&expiry<=Math.floor(Date.now()/1000)+600,'TTL de 10 minutos');
  check(typeof server.credential==='string'&&server.credential.length>0,'password HMAC');
  equal(fake.calls.length,2,'somente Auth e RPC devem ser consultados');
});

Deno.test('valida formato ICE, esquemas, credenciais e limites antes de repassar',()=>{
  const valid=validateIceServers([
    {urls:'stun:stun.example.com'},
    {urls:['turn:relay.example:3478?transport=udp','turns:relay.example:5349'],username:'user',credential:'secret'},
  ]);
  check(valid && valid.length===2,'servidores STUN e TURN válidos');
  const invalid=[
    null,
    [],
    [{urls:'https://not-an-ice-server.example'}],
    [{urls:'turn:relay.example'}],
    [{urls:'turn:relay.example',username:'user',credential:'secret'+String.fromCharCode(10)+'forged'}],
    [{urls:'turn:relay.example',username:'user',credential:'secret'+String.fromCharCode(10)+'forged'}],
    [{urls:['stun:ok.example','javascript:alert(1)']}],
    [{urls:'stun:ok.example'.repeat(200)}],
    [{urls:'stun:one.example'}, ...Array.from({length:16},(_,i)=>({urls:'stun:'+i+'.example'}))],
  ];
  for(const item of invalid) check(validateIceServers(item)===null,'ICE inválido precisa ser recusado');
});

Deno.test('Metered recusa URL HTTP e URL com userinfo antes de chamar o provedor',async()=>{
  for(const url of ['http://metered.example/creds','https://user:pass@metered.example/creds']) {
    const fake=mock({provider:async()=>{throw new Error('não deveria chamar URL insegura');}});
    const response=await run({METERED_TURN_API:url},fake);
    equal(response.status,503,'URL Metered insegura');
    equal(fake.calls.length,2,'somente Auth e RPC');
  }
});

Deno.test('Metered recusa listas ICE inválidas em vez de repassá-las ao navegador',async()=>{
  const invalid=[
    {iceServers:[{urls:'https://evil.example'}]},
    {iceServers:[{urls:'turn:relay.example'}]},
    {iceServers:[{urls:'turn:relay.example',username:'u',credential:'p'+String.fromCharCode(13,10)+'forged'}]},
  ];
  for(const data of invalid) {
    const fake=mock({provider:async()=>json(data)});
    equal((await run({METERED_TURN_API:'https://metered.example/creds'},fake)).status,502,'ICE inválido no Metered');
  }
});

Deno.test('COTURN_HOST malformado é recusado em vez de construir URLs ICE inválidas',async()=>{
  const fake=mock();
  const response=await run({COTURN_SECRET:'secret',COTURN_HOST:'relay.example/path'},fake);
  equal(response.status,503,'hostname coturn malformado');
});

Deno.test('Metered repassa tanto array simples quanto objeto iceServers',async()=>{
  for(const data of [
    [{urls:'turn:relay.example:3478',username:'u',credential:'p'}],
    {iceServers:[{urls:'turns:relay.example:5349',username:'u',credential:'p'}]},
  ]) {
    const fake=mock({provider:async(url)=>url==='https://metered.example/creds'?json(data):json({})});
    const response=await run({METERED_TURN_API:'https://metered.example/creds'},fake);
    equal(response.status,200,'Metered válido');
    const body=await response.json();
    equal(body.iceServers.length,1,'lista ICE');
  }
});

Deno.test('Metered converte indisponibilidade, limite e resposta inválida em erros consistentes',async()=>{
  const cases=[
    {provider:async()=>{throw new Error('offline');},status:502},
    {provider:async()=>json({message:'limit'},429),status:429},
    {provider:async()=>json({message:'oops'},500),status:502},
    {provider:async()=>json({unexpected:true}),status:502},
    {provider:async()=>new Response('not-json'),status:502},
  ];
  for(const item of cases) {
    const fake=mock({provider:item.provider});
    const response=await run({METERED_TURN_API:'https://metered.example/creds'},fake);
    equal(response.status,item.status,'erro do Metered');
  }
});

Deno.test('Cloudflare recebe TTL 600 e key codificada na URL',async()=>{
  let captured:{url:string,init?:RequestInit}|undefined;
  const fake=mock({provider:async(url,init)=>{
    captured={url,init};
    return json({iceServers:[{urls:'turn:cf.example',username:'u',credential:'p'}]});
  }});
  const response=await run({TURN_KEY_ID:'key/segment',TURN_API_TOKEN:'cf-secret'},fake);
  equal(response.status,200,'Cloudflare');
  check(captured?.url.includes('key%2Fsegment'),'key precisa ser codificada');
  equal(new Headers(captured?.init?.headers).get('authorization'),'Bearer cf-secret','token Cloudflare');
  equal(JSON.parse(String(captured?.init?.body)).ttl,600,'TTL Cloudflare');
  equal((await response.json()).iceServers.length,1,'iceServers Cloudflare');
});

Deno.test('ausência de qualquer servidor TURN retorna misconfigured',async()=>{
  const fake=mock();
  const response=await run({},fake);
  equal(response.status,503,'TURN não configurado');
  equal((await response.json()).code,'misconfigured','código estruturado');
});

Deno.test('erros e respostas inválidas do Cloudflare são mapeados para 429/502',async()=>{
  const limited=mock({provider:async()=>json({message:'rate limit'},429)});
  equal((await run({TURN_KEY_ID:'key',TURN_API_TOKEN:'token'},limited)).status,429,'429 Cloudflare');
  for(const provider of [
    async()=>{throw new Error('offline');},
    async()=>json({message:'error'},500),
    async()=>json({notIceServers:true}),
    async()=>json({iceServers:[{urls:'turn:relay.example'}]}),
    async()=>new Response('invalid-json'),
  ]) {
    const fake=mock({provider});
    equal((await run({TURN_KEY_ID:'key',TURN_API_TOKEN:'token'},fake)).status,502,'falha Cloudflare');
  }
});
