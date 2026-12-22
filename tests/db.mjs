import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Caminhos ancorados na raiz do repositório (não dependem do cwd de quem roda o teste).
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const migrationsDir = process.env.TEST_MIGRATIONS_DIR
  ? path.resolve(process.env.TEST_MIGRATIONS_DIR)
  : path.join(root, 'supabase', 'migrations');

// Todas as migrações *.sql da pasta, em ordem cronológica (nomes prefixados com
// timestamp YYYYMMDDHHMMSS sorteam lexicograficamente == ordem de aplicação).
// Arquivos novos (ex.: hardening.sql) são pegos automaticamente.
export function migrationFiles() {
  return readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort();
}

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
  // Stubs do pg_cron (a extensão real não existe no PGlite): schema, tabela cron.job
  // e funções schedule/unschedule funcionais o bastante para a lógica de reagendamento
  // das migrações (exists(select 1 from cron.job where jobname=...)) se comportar como
  // em produção. Assim as migrações rodam INTEIRAS, sem descartar código.
  await db.exec(`
    create schema if not exists cron;
    create table if not exists cron.job(
      jobid bigint primary key generated always as identity,
      jobname text not null,
      schedule text not null default '',
      command text not null default ''
    );
    create or replace function cron.schedule(job_name text, sched text, cmd text default '')
      returns bigint language plpgsql as $$
    declare id bigint;
    begin
      insert into cron.job(jobname,schedule,command) values(job_name,sched,cmd) returning jobid into id;
      return id;
    end $$;
    create or replace function cron.unschedule(job_name text)
      returns boolean language plpgsql as $$
    declare n bigint;
    begin
      delete from cron.job where jobname=job_name;
      get diagnostics n=row_count;
      return n>0;
    end $$;
  `);
  for (const name of migrationFiles()) {
    // Neutraliza APENAS a linha da extensão (impossível no PGlite); todo o resto do
    // arquivo — inclusive o que vier depois da antiga linha do cron — é executado.
    const sql = readFileSync(path.join(migrationsDir, name), 'utf8')
      .replace(/create\s+extension\s+(?:if\s+not\s+exists\s+)?pg_cron\s*;?/gi, '-- pg_cron: stubbed by tests/db.mjs');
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

// Smoke test ao rodar direto (node tests/db.mjs): aplica todas as migrações e
// confirma que os stubs de cron ficaram ativos. Em import, nada é executado.
const invokedDirectly = Boolean(process.argv[1]) &&
  fileURLToPath(import.meta.url).toLowerCase() === path.resolve(process.argv[1]).toLowerCase();
if (invokedDirectly) {
  const { db } = await database();
  try {
    const tables = await db.query("select tablename from pg_tables where schemaname='telinha' order by tablename");
    const jobs = await db.query('select jobname from cron.job order by jobname');
    console.log(`OK • ${migrationFiles().length} migrações aplicadas na ordem: ${migrationFiles().join(', ')}`);
    console.log(`OK • schema telinha: ${tables.rows.map(r=>r.tablename).join(', ')}`);
    console.log(`OK • stub cron ativo; jobs registrados: ${jobs.rows.map(r=>r.jobname).join(', ') || '(nenhum)'}`);
  } finally {
    await db.close();
  }
}