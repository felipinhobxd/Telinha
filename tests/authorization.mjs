import assert from 'node:assert/strict';
import {database} from './db.mjs';

const {db,call}=await database();
async function identity(name) {
  const id=crypto.randomUUID();
  await call(id,'profile',{name});
  return id;
}
try {
  const unregistered=crypto.randomUUID();
  await assert.rejects(call(unregistered,'create'),/Salve seu nome primeiro/);
  await assert.rejects(call(crypto.randomUUID(),'profile',{name:'   '}),/Nome/);
  await assert.rejects(call(crypto.randomUUID(),'profile',{name:'N'.repeat(33)}),/Nome/);
  await assert.rejects(call(crypto.randomUUID(),'profile',{name:'Pessoa',photo:'data:image/png;base64,AA=='}),/foto/);
  const photoUser=crypto.randomUUID();
  await call(photoUser,'profile',{name:'Foto válida',photo:'data:image/jpeg;base64,AA=='});
  console.log('OK • pré-condição de perfil e validações de nome/foto');

  const owner=await identity('Dono');
  const friend=await identity('Amigo');
  const stranger=await identity('Estranho');
  const ownerCode=(await call(owner,'contacts')).me.code;
  const friendCode=(await call(friend,'contacts')).me.code;
  assert.match(ownerCode,/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{16}$/,'código deve usar 16 caracteres não ambíguos');
  assert.equal((await call(owner,'add',{code:ownerCode})).error,'Código de amigo inválido.','não pode adicionar o próprio código');
  await call(friend,'add',{code:ownerCode.toLowerCase()});
  await call(owner,'add',{code:friendCode});
  assert.equal((await call(owner,'contacts')).friends.length,1,'amizade reversa não pode duplicar o vínculo');
  await call(owner,'accept',{code:friendCode});
  assert.equal((await call(owner,'contacts')).friends[0].state,'friend');
  await call(owner,'remove',{code:friendCode.toLowerCase()});
  assert.equal((await call(owner,'contacts')).friends.length,0);
  console.log('OK • códigos de amizade, comparação sem caixa, unicidade e remoção');

  const room=await call(owner,'create');
  const seatA={...room,...await call(friend,'join',room)};
  const seatB={...room,...await call(stranger,'join',room)};
  await assert.rejects(call(stranger,'approve',seatA),/Acesso negado/);
  await assert.rejects(call(friend,'kick',seatA),/Acesso negado/);
  const forged=await call(stranger,'state',seatA);
  assert.equal(forged.ended,true,'um espectador não pode consultar a sessão de outro');
  await call(owner,'approve',seatA);
  await assert.rejects(call(stranger,'turn',seatB),/Acesso negado/);
  const viewerState=await call(friend,'state',seatA);
  assert.equal(viewerState.status,'approved');
  assert.equal(viewerState.peers.length,1,'espectador só pode ver sua própria conexão');

  const offer={type:'offer',data:{type:'offer',sdp:'v=0'}};
  const answer={type:'answer',data:{type:'answer',sdp:'v=0'}};
  await assert.rejects(call(owner,'signal',{...seatA,signal:answer}),/Sinal inválido/);
  await assert.rejects(call(friend,'signal',{...seatA,signal:offer}),/Sinal inválido/);
  await call(owner,'signal',{...seatA,signal:offer});
  const receivedOffer=await call(friend,'state',seatA);
  assert.ok(receivedOffer.peers[0].signals.some(signal=>signal.type==='offer'));
  await call(friend,'signal',{...seatA,signal:answer});
  await call(friend,'signal',{...seatA,signal:{type:'restart',data:{}}});
  const received=await call(owner,'state',room);
  const signals=received.peers.find(peer=>peer.generation===seatA.generation).signals;
  assert.ok(signals.some(signal=>signal.type==='answer'));
  assert.ok(signals.some(signal=>signal.type==='restart'));
  await assert.rejects(call(owner,'signal',{...seatA,signal:{type:'restart',data:{}}}),/Sinal inválido/);
  await call(friend,'signal',{...seatA,signal:{type:'ice',data:{candidate:'x'.repeat(3000)}}});
  await assert.rejects(call(friend,'signal',{...seatA,signal:{type:'ice',data:{candidate:'x'.repeat(4000)}}}),/Sinal inválido/);
  await assert.rejects(call(owner,'unknown_operation',room),/Acesso negado/);
  await assert.rejects(call(owner,'state',{...room,extra:'x'.repeat(33000)}),/inválidos/);
  await call(owner,'deny',seatB);
  assert.equal((await call(stranger,'state',seatB)).status,'denied');
  console.log('OK • isolamento entre sessões, moderação, TURN, direção/tamanho dos sinais e payload');

  const queueOwner=await identity('Fila');
  const queueRoom=await call(queueOwner,'create');
  for(let i=0;i<16;i++) {
    const waiting=await identity('Fila '+i);
    await call(waiting,'join',queueRoom);
  }
  const overflow=await identity('Fila excedente');
  await assert.rejects(call(overflow,'join',queueRoom),/Fila cheia/);
  console.log('OK • fila de entrada aceita no máximo 16 pedidos pendentes');

  const profileLimited=await identity('Quota perfil');
  for(let i=1;i<15;i++) await call(profileLimited,'profile',{name:'Quota '+i});
  await assert.rejects(call(profileLimited,'profile',{name:'Excedeu'}),/Limite/);

  const createLimited=await identity('Quota sala');
  for(let i=0;i<5;i++) await call(createLimited,'create');
  await assert.rejects(call(createLimited,'create'),/Limite/);

  const joinOwner=await identity('Host quota');
  const joinRoom=await call(joinOwner,'create');
  const joinLimited=await identity('Viewer quota');
  for(let i=0;i<12;i++) await call(joinLimited,'join',joinRoom);
  await assert.rejects(call(joinLimited,'join',joinRoom),/Limite/);

  const guessOwner=await identity('Tentativas inválidas');
  for(let i=0;i<10;i++) {
    const result=await call(guessOwner,'add',{code:'INVALIDO'+i});
    assert.equal(result.error,'Código de amigo inválido.','a resposta de código inválido deve preservar a quota');
  }
  await assert.rejects(call(guessOwner,'add',{code:'OUTROCODIGO'}),/Limite/);

  const inviteOwner=await identity('Convites');
  const inviteTarget=await identity('Alvo');
  const inviteCode=(await call(inviteTarget,'contacts')).me.code;
  for(let i=0;i<10;i++) await call(inviteOwner,'add',{code:inviteCode});
  await assert.rejects(call(inviteOwner,'add',{code:inviteCode}),/Limite/);
  console.log('OK • limites exatos de perfil, salas, entradas e tentativas válidas/inválidas de amizade');
} finally {
  await db.close();
}
