import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';

export async function database() {
  const db = new PGlite();
  await db.exec(`
    create schema auth;
    create role authenticated;
    create role anon;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql as $$select current_setting('test.uid')::uuid$$;
    create schema realtime;
    create table realtime.messages(extension text);
    alter table realtime.messages enable row level security;
    create function realtime.topic() returns text language sql as $$select current_setting('test.topic')$$;
    create function realtime.send(jsonb,text,text,boolean) returns void language sql as $$select null::void$$;
  `);
  for (const name of readdirSync('supabase/migrations').sort()) {
    const sql = readFileSync('supabase/migrations/'+name,'utf8').split('create extension if not exists pg_cron')[0];
    await db.exec(sql);
  }
  const call = async (id,op,args={}) => db.transaction(async tx=>{
    await tx.query('insert into auth.users values($1) on conflict do nothing',[id]);
    await tx.query("select set_config('test.uid',$1,true)",[id]);
    await tx.exec('set local role authenticated');
    return (await tx.query('select public.telinha_room($1,$2::jsonb) as data',[op, JSON.stringify(args)])).rows[0].data;
  });
  return {db,call};
}
