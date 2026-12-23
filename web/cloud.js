import { createClient } from '@supabase/supabase-js';

const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_PUBLISHABLE_KEY, {
  auth: { detectSessionInUrl: false },
  global: { fetch: (input, init) => fetch(input, {...init, signal: AbortSignal.timeout(12000)}) }
});

// Assinatura Realtime única por identidade: login() pode ser chamado de novo (ex.:
// "Tentar novamente" depois de uma falha em contacts()), então reaproveita o canal
// existente em vez de duplicar listeners e loops de reconexão.
let realtime = null; // { topic, wake, channel, attempt, timer }

function connectChannel(topic) {
  if (realtime?.topic !== topic) return;
  const chan = db.channel(topic, {config:{ private:true }});
  realtime.channel = chan;
  chan.on('broadcast', {event:'sync'}, event => realtime?.wake?.(event))
    .subscribe(state => {
      if (realtime?.channel !== chan) return; // evento tardio de um canal já substituído
      if (state === 'SUBSCRIBED') {
        realtime.attempt = 0;
        realtime.wake?.();
      } else if (state === 'CHANNEL_ERROR' || state === 'TIMED_OUT' || state === 'CLOSED') {
        // Backoff exponencial: 1s → 2s → 4s → … com teto de 30s.
        const delay = Math.min(1000 * 2 ** realtime.attempt++, 30000);
        realtime.channel = null;
        // Remove o canal antigo antes de re-assinar para não haver assinatura duplicada.
        db.removeChannel(chan).catch(() => {}).finally(() => {
          if (realtime?.topic !== topic) return;
          realtime.timer = setTimeout(() => connectChannel(topic), delay);
        });
      }
    });
}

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
  // O supabase-js renova a sessão sozinho e reaplica o token no Realtime a cada
  // TOKEN_REFRESHED (auth.onAuthStateChange), então sessões longas mantêm o canal.
  const topic = 'telinha:' + session.user.id;
  if (realtime?.topic === topic) {
    realtime.wake = wake;
    return session.user.id;
  }
  if (realtime) {
    clearTimeout(realtime.timer);
    if (realtime.channel) void db.removeChannel(realtime.channel).catch(() => {});
  }
  realtime = { topic, wake, channel: null, attempt: 0, timer: null };
  connectChannel(topic);
  return session.user.id;
}

export async function call(op, args = {}) {
  const {data, error} = await db.rpc('telinha_room', {op, args});
  if (error) throw Error(error.message);
  // Algumas validações precisam devolver erro como dado para que a quota da tentativa
  // seja confirmada no PostgreSQL, em vez de ser revertida junto com uma exceção.
  if (data?.error) throw Error(data.error);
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
  if (realtime) {
    clearTimeout(realtime.timer);
    const channel = realtime.channel;
    realtime = null;
    if (channel) void db.removeChannel(channel).catch(() => {});
  }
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
