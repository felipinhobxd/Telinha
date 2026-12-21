import {database} from './db.mjs';
import assert from 'node:assert/strict';

const {db,call}=await database();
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
} finally {await db.close()}
