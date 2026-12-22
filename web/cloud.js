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
  await db.realtime.setAuth(session.access_token);
  db.channel('telinha:' + session.user.id, {config:{ private:true }})
    .on('broadcast', {event:'sync'}, wake)
    .subscribe(state => { if (state === 'SUBSCRIBED') wake(); });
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
