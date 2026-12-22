import { createClient } from '@supabase/supabase-js';

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_PUBLISHABLE_KEY, {
  auth: { detectSessionInUrl: false },
  global: { fetch: (input, init) => fetch(input, {...init, signal: AbortSignal.timeout(12000)}) }
});

export async function login(wake) {
  const cached = await db.auth.getSession();
  if (cached.error) throw cached.error;
  const result = cached.data.session ? cached : await db.auth.signInAnonymously();
  if (result.error) throw result.error;
  const session = result.data.session;
  // Sem o token no Realtime o canal privado não recebe broadcasts e todo o "wake" de
  // sinalização morre em silêncio; a falha vira um erro claro para o chamador tratar.
  try {
    await db.realtime.setAuth(session.access_token);
  } catch (err) {
    throw Error('Não foi possível autenticar o canal em tempo real: ' + (err?.message || 'erro desconhecido'));
  }
  // Nota: o supabase-js renova a sessão sozinho, mas o token do Realtime fixado acima
  // (setAuth) não é reaplicado após a renovação — se o canal cair horas depois, só um
  // novo login (recarregar a página) restaura o token. Este módulo não tem heartbeat/presence.
  const topic = 'telinha:' + session.user.id;
  let channel = null; // canal atual (null durante o backoff de re-conexão)
  let attempt = 0;    // falhas seguidas; zera ao voltar a SUBSCRIBED

  function subscribe() {
    const chan = db.channel(topic, {config:{ private:true }});
    channel = chan;
    chan.on('broadcast', {event:'sync'}, wake)
      .subscribe(state => {
        if (channel !== chan) return; // evento tardio de um canal já substituído
        if (state === 'SUBSCRIBED') {
          attempt = 0;
          wake();
        } else if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT') {
          // Backoff exponencial: 1s → 2s → 4s → … com teto de 30s.
          const delay = Math.min(1000 * 2 ** attempt++, 30000);
          channel = null;
          // Remove o canal antigo antes de re-assinar para não haver assinatura duplicada.
          db.removeChannel(chan).catch(() => {}).finally(() => setTimeout(subscribe, delay));
        }
      });
  }
  subscribe();
  return session.user.id;
}

export async function call(op, args = {}) {
  const {data, error} = await db.rpc('telinha_room', {op, args});
  if (error) throw Error(error.message);
  if (data.ended) {
    const reason = {denied:'Entrada recusada.', kicked:'Você foi removido da sala.'};
    throw Object.assign(Error(reason[data.status] || 'Sala encerrada ou expirada.'), {status:404, removed:!!data.status});
  }
  return data;
}

// Saída durante o fechamento da página: keepalive dá ao navegador a melhor chance de
// entregar a remoção do assento, evitando espectadores fantasma por até 3 minutos.
export async function bye(op, args = {}) {
  const session = (await db.auth.getSession()).data.session;
  if (!session) return;
  await fetch(process.env.SUPABASE_URL + '/rest/v1/rpc/telinha_room', {
    method: 'POST', keepalive: true,
    headers: {
      'Content-Type': 'application/json',
      apikey: process.env.SUPABASE_PUBLISHABLE_KEY,
      Authorization: 'Bearer ' + session.access_token,
    },
    body: JSON.stringify({op, args}),
  }).catch(() => {});
}

export async function signOut() {
  await db.auth.signOut();
}

export async function ice(current) {
  if (current.turnUntil > Date.now()) return current.iceServers;
  if (!current.loadingTurn) {
    current.loadingTurn = db.functions.invoke('turn', {body:{id:current.id,generation:current.generation}})
      .then(({data,error})=>{
        if (error || !data?.iceServers) throw Error('TURN indisponível');
        current.turnUntil = Date.now()+480000;
        return current.iceServers = [data.iceServers].flat();
      }).finally(()=>{current.loadingTurn=null;});
  }
  return current.loadingTurn;
}
