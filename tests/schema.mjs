import assert from 'node:assert/strict';
import { database } from './db.mjs';

const {db}=await database();
try {
  const tables=await db.query("select c.relname,c.relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='telinha' and c.relkind='r' order by c.relname");
  const names=tables.rows.map(row=>row.relname);
  assert.deepEqual(names,['friends','profiles','quotas','rooms','seats','signals']);
  for (const table of tables.rows) {
    assert.equal(table.relrowsecurity,true,'RLS precisa estar ativo em telinha.'+table.relname);
    assert.equal(await privilege(db,'authenticated',table.relname),false,'authenticated não pode acessar diretamente '+table.relname);
    assert.equal(await privilege(db,'anon',table.relname),false,'anon não pode acessar diretamente '+table.relname);
  }
  console.log('OK • RLS habilitado e acesso direto revogado nas seis tabelas privadas');

  const schemaAccess=await db.query("select has_schema_privilege('authenticated','telinha','USAGE') as authenticated,has_schema_privilege('anon','telinha','USAGE') as anonymous");
  assert.equal(schemaAccess.rows[0].authenticated,true);
  assert.equal(schemaAccess.rows[0].anonymous,false);

  const grants=await db.query("select has_function_privilege('authenticated','public.telinha_room(text,jsonb)','EXECUTE') as api_auth,has_function_privilege('anon','public.telinha_room(text,jsonb)','EXECUTE') as api_anon,has_function_privilege('authenticated','telinha.room_action(text,jsonb)','EXECUTE') as action_auth,has_function_privilege('authenticated','telinha.quota(uuid,text,integer)','EXECUTE') as quota_auth,has_function_privilege('anon','telinha.dispatch(text,jsonb)','EXECUTE') as dispatch_anon,has_function_privilege('authenticated','telinha.dispatch_with_add(text,jsonb)','EXECUTE') as add_dispatch_auth,has_function_privilege('anon','telinha.dispatch_with_add(text,jsonb)','EXECUTE') as add_dispatch_anon");
  assert.deepEqual(grants.rows[0],{api_auth:true,api_anon:false,action_auth:false,quota_auth:false,dispatch_anon:false,add_dispatch_auth:true,add_dispatch_anon:false});
  console.log('OK • privilégios das RPCs: somente a entrada pública autenticada fica exposta');

  const routines=await db.query("select n.nspname,p.proname,p.prosecdef,coalesce(array_to_string(p.proconfig,','),'') as config from pg_proc p join pg_namespace n on n.oid=p.pronamespace where (n.nspname='telinha' and p.proname in ('dispatch','dispatch_with_add','room_action')) or (n.nspname='public' and p.proname='telinha_room')");
  const routine=(schemaName,name)=>routines.rows.find(row=>row.nspname===schemaName&&row.proname===name);
  for (const name of ['dispatch','dispatch_with_add','room_action']) {
    const fn=routine('telinha',name);
    assert.ok(fn,'função ausente: '+name);
    assert.equal(fn.prosecdef,true,name+' precisa ser SECURITY DEFINER');
    assert.match(fn.config,/search_path=/,name+' precisa fixar search_path');
  }
  const api=routine('public','telinha_room');
  assert.ok(api);
  assert.equal(api.prosecdef,false,'RPC pública deve continuar SECURITY INVOKER');
  assert.match(api.config,/search_path=/);
  console.log('OK • SECURITY DEFINER/INVOKER e search_path das funções sensíveis');

  const dispatchDefinition=await db.query("select pg_get_functiondef('telinha.dispatch(text,jsonb)'::regprocedure) as definition");
  const dispatchSql=dispatchDefinition.rows[0].definition.toLowerCase().replace(/\s+/g,' ');
  const roomLookup=dispatchSql.indexOf('select * into r from telinha.rooms');
  const roomLock=dispatchSql.indexOf('for update',roomLookup);
  const approvalBranch=dispatchSql.indexOf("if op in ('approve','deny','kick','join')");
  const approvalCap=dispatchSql.indexOf("if op='approve'");
  assert.ok(roomLookup>=0 && roomLock>roomLookup,'a sala precisa ser bloqueada com FOR UPDATE');
  assert.ok(approvalBranch>roomLock && approvalCap>approvalBranch,'o bloqueio da sala deve acontecer antes da verificação do limite');
  assert.ok(dispatchSql.includes('>=4'),'o limite de espectadores deve continuar em quatro');
  console.log('OK • dispatcher bloqueia a sala antes de verificar o limite de aprovações');

  const policies=await db.query("select policyname,roles,cmd,qual from pg_policies where schemaname='realtime' and tablename='messages'");
  const inbox=policies.rows.find(policy=>policy.policyname==='telinha_inbox');
  assert.ok(inbox,'política de leitura Realtime ausente');
  assert.deepEqual(inbox.roles,['authenticated']);
  assert.equal(inbox.cmd,'SELECT');
  assert.ok(inbox.qual.includes('realtime.topic'));
  assert.ok(inbox.qual.includes('auth.uid'));
  console.log('OK • Realtime restringe a leitura ao tópico privado da identidade autenticada');

  const indexes=await db.query("select indexname,indexdef from pg_indexes where schemaname='telinha'");
  const codeIndex=indexes.rows.find(row=>row.indexname==='telinha_profiles_code_ci');
  assert.ok(codeIndex);
  assert.match(codeIndex.indexdef,/UNIQUE/i);
  assert.ok(codeIndex.indexdef.toLowerCase().includes('upper(code)'));
  assert.ok(indexes.rows.some(row=>row.indexname==='one_friendship'));
  assert.ok(indexes.rows.some(row=>/signals.*seat.*seq/.test(row.indexdef)));
  console.log('OK • unicidade de códigos, amizades e índice da fila de sinais');

  const cron=await db.query("select jobname,schedule,command from cron.job where jobname='telinha-expire'");
  assert.equal(cron.rows.length,1,'deve existir exatamente um job de limpeza');
  assert.equal(cron.rows[0].schedule,'* * * * *');
  assert.ok(cron.rows[0].command.toLowerCase().includes('delete from telinha.rooms'));
  assert.ok(cron.rows[0].command.toLowerCase().includes('delete from telinha.seats'));
  assert.ok(cron.rows[0].command.toLowerCase().includes('delete from telinha.quotas'));
  console.log('OK • cron de expiração remove salas, assentos e quotas antigas');

  const constraints=await db.query("select conname from pg_constraint c join pg_namespace n on n.oid=c.connamespace where n.nspname='telinha'");
  const constraintNames=constraints.rows.map(row=>row.conname);
  for (const expected of ['seats_status_check','profiles_name_check','profiles_photo_check','friends_check']) {
    assert.ok(constraintNames.includes(expected),'constraint ausente: '+expected);
  }
  console.log('OK • constraints de status, nome, foto e autoamizade');
} finally {
  await db.close();
}

async function privilege(db,role,table) {
  const result=await db.query("select has_table_privilege($1,$2,'SELECT') as allowed",[role,'telinha.'+table]);
  return result.rows[0].allowed;
}
