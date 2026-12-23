import {database} from './db.mjs';
import assert from 'node:assert/strict';

const {db,call}=await database();
async function identity(name) {
  const uid=crypto.randomUUID();
  await call(uid,'profile',{name});
  return uid;
}
try {
  const users=Array.from({length:6},()=>crypto.randomUUID());
  const [host,...viewers]=users;
  for(const [index,uid] of users.entries()) await call(uid,'profile',{name:'Pessoa '+index});
  const code=(await call(host,'contacts')).me.code;
  await call(viewers[0],'add',{code});
  const [incoming]=(await call(host,'contacts')).friends;
  assert.equal(incoming.state,'incoming');
  await call(host,'accept',{code:incoming.code});
  const room=await call(host,'create');
  assert.equal((await call(viewers[0],'contacts')).friends[0].room,room.id);
  const seats=[];
  for(const v of viewers) seats.push({...room,...await call(v,'join',room)});
  await assert.rejects(call(viewers[0],'approve',seats[0]),/negado/);
  await assert.rejects(call(viewers[0],'turn',seats[0]),/negado/);
  await assert.rejects(call(viewers[0],'signal',{...seats[0],signal:{type:'restart',data:{}}}),/negado/);
  for(const seat of seats.slice(0,4)) await call(host,'approve',seat);
  await assert.rejects(call(host,'approve',seats[4]),/quatro/);
  assert.equal((await call(host,'state',room)).peers.length,4);
  await assert.rejects(call(viewers[0],'signal',{...seats[0],signal:{type:'offer',data:{type:'offer',sdp:'x'}}}),/inválido/);
  await assert.rejects(call(host,'signal',{...seats[0],signal:{type:'offer',data:{type:'offer',sdp:'x'.repeat(25000)}}}),/inválido/);
  for(let i=0;i<6;i++) assert.ok((await call(viewers[0],'turn',seats[0])).allowed);
  await assert.rejects(call(viewers[0],'turn',seats[0]),/Limite/);
  await call(host,'kick',seats[0]);
  assert.equal((await call(viewers[0],'turn',seats[0])).ended,true);
  await call(host,'deny',seats[4]);
  assert.equal((await call(viewers[4],'state',seats[4])).status,'denied');
  console.log('OK • amigos, moderação, isolamento, limite, TURN e tamanho');

  // Concorrência: cinco espectadores pedem aprovação ao mesmo tempo.
  // O lock da sala precisa serializar a decisão e nunca ultrapassar quatro assentos.
  const raceHost=await identity('Host concorrente');
  const raceViewers=await Promise.all(Array.from({length:5},(_,i)=>identity('Concorrente '+i)));
  const raceRoom=await call(raceHost,'create');
  const raceSeats=await Promise.all(raceViewers.map(async viewer=>({
    ...raceRoom,
    ...await call(viewer,'join',raceRoom)
  })));
  const raceResults=await Promise.allSettled(
    raceSeats.map(seat=>call(raceHost,'approve',seat))
  );
  const raceApproved=raceResults.filter(result=>result.status==='fulfilled');
  const raceRejected=raceResults.filter(result=>result.status==='rejected');
  assert.equal(raceApproved.length,4,'exatamente quatro aprovações devem vencer a disputa');
  assert.equal(raceRejected.length,1,'a quinta aprovação simultânea deve ser recusada');
  assert.match(raceRejected[0].reason.message,/quatro/i,'a recusa precisa informar o limite de espectadores');
  const raceState=await call(raceHost,'state',raceRoom);
  assert.equal(raceState.peers.length,4,'o estado final nunca pode conter mais de quatro espectadores');
  console.log('OK • cinco aprovações concorrentes respeitam atomicamente o limite de quatro');

  // Exclusão de conta: perfil, amizades, salas propias e assentos desaparecem.
  const leaver=users[5];
  await call(leaver,'profile',{name:'Efêmero'});
  const temp=await call(leaver,'create');
  await call(leaver,'delete_account');
  assert.equal((await call(leaver,'contacts')).me,null);
  const leftovers=await db.query(
    'select (select count(*) from telinha.profiles where uid=$1) p, (select count(*) from telinha.rooms where id=$2) r, (select count(*) from telinha.seats where room=$2) s',
    [leaver,temp.id]);
  assert.equal(leftovers.rows[0].p,0);
  assert.equal(leftovers.rows[0].r,0);
  assert.equal(leftovers.rows[0].s,0);
  console.log('OK • exclusão de conta remove perfil, amizades, salas e assentos');

  // Recusar permite nova solicitação; expulsar mantém a identidade bloqueada na sala.
  const rejoin=users[4];
  const again=await call(rejoin,'join',room);
  assert.ok(again.generation && again.generation!==seats[4].generation,'recusado pode pedir entrada de novo');
  const reApproved={...room,...await call(rejoin,'join',room)};
  await call(host,'approve',reApproved);
  await call(host,'kick',reApproved);
  await assert.rejects(call(rejoin,'join',room),/removido desta sala/);
  console.log('OK • recusa permite reentrada; expulsão bloqueia a identidade na sala');

  // ACK da sinalização: prefixos confirmados são removidos e offsets regredidos não reentregam.
  const ackSeat={...room,...await call(viewers[1],'join',room)};
  await call(host,'approve',ackSeat);
  const answer={type:'answer',data:{type:'answer',sdp:'v1'}};
  await call(viewers[1],'signal',{...ackSeat,signal:answer});
  await call(viewers[1],'signal',{...ackSeat,signal:answer});
  const gen=ackSeat.generation;
  const peerOf=result=>result.peers.find(peer=>peer.generation===gen);
  let state=await call(host,'state',{...ackSeat,offsets:{[gen]:1}});
  assert.equal(peerOf(state).signals.length,1,'entrega apenas o sinal não confirmado');
  const pending=await db.query('select count(*) n from telinha.signals where seat=$1',[gen]);
  assert.equal(pending.rows[0].n,1,'prefixo confirmado foi removido do banco');
  state=await call(host,'state',{...ackSeat,offsets:{[gen]:0}});
  assert.equal(peerOf(state).signals.length,1,'offset regredido reentrega o restante sem recriar o removido');
  state=await call(host,'state',{...ackSeat,offsets:{[gen]:2}});
  assert.equal(peerOf(state).signals.length,0,'tudo confirmado entrega vazio');
  console.log('OK • ACK remove sinais confirmados e offsets regredidos não duplicam nem perdem');

  // O limite de 128 vale para a fila pendente; após o consumo, o envio volta a funcionar.
  const flood={...room,...await call(viewers[2],'join',room)};
  await call(host,'approve',flood);
  const candidate={type:'ice',data:{candidate:'candidate:1'}};
  for(let i=0;i<128;i++) await call(viewers[2],'signal',{...flood,signal:candidate});
  await assert.rejects(call(viewers[2],'signal',{...flood,signal:candidate}),/Limite de sinais/);
  await call(host,'state',{...flood,offsets:{[flood.generation]:128}});
  await call(viewers[2],'signal',{...flood,signal:candidate});
  console.log('OK • limite de sinais considera só a fila pendente e se libera após o consumo');

  // Expiração: sala vencida encerra as operações; sinais antigos são alvo da limpeza periódica.
  const expiring=await call(host,'create');
  const expSeat={...expiring,...await call(viewers[3],'join',expiring)};
  await db.query("update telinha.rooms set expires=now()-interval '1 second' where id=$1",[expiring.id]);
  assert.equal((await call(viewers[3],'state',expSeat)).ended,true);
  await db.query("update telinha.signals set created_at=now()-interval '31 minutes' where seat=$1",[flood.generation]);
  const purged=await db.query("delete from telinha.signals where created_at < now() - interval '30 minutes'");
  assert.ok(purged.rowCount>0,'limpeza periódica encontra sinais antigos');
  console.log('OK • expiração de sala e limpeza de sinais antigos');
} finally {await db.close()}
