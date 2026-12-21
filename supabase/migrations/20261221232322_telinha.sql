-- Only RPCs may access the private schema. Each user listens to their own inbox.
create schema if not exists telinha;
revoke all on schema telinha from public, anon;
grant usage on schema telinha to authenticated;

create table telinha.rooms (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users on delete cascade,
  expires timestamptz not null default now() + interval '3 minutes'
);
create table telinha.seats (
  id uuid primary key default gen_random_uuid(),
  room uuid not null references telinha.rooms on delete cascade,
  viewer uuid not null references auth.users on delete cascade,
  status text not null default 'pending' check (status in ('pending','approved','denied','kicked')),
  expires timestamptz not null default now() + interval '3 minutes',
  unique(room,viewer)
);
create table telinha.signals (
  seq bigint generated always as identity primary key,
  seat uuid not null references telinha.seats on delete cascade,
  sender uuid not null,
  payload jsonb not null check (octet_length(payload::text)<=24576)
);
create index on telinha.signals(seat,seq);
create table telinha.quotas (
  uid uuid not null, kind text not null, bucket bigint not null, used int not null,
  primary key(uid,kind)
);
alter table telinha.rooms enable row level security;
alter table telinha.seats enable row level security;
alter table telinha.signals enable row level security;
alter table telinha.quotas enable row level security;
revoke all on all tables in schema telinha from public, anon, authenticated;

create policy telinha_inbox on realtime.messages for select to authenticated
using (extension='broadcast' and realtime.topic() = 'telinha:' || (select auth.uid())::text);

create function telinha.quota(u uuid,k text,cap int) returns void
language plpgsql set search_path='' as $$
declare b bigint := floor(extract(epoch from now())/60);
begin
  insert into telinha.quotas as q values(u,k,b,1)
  on conflict(uid,kind) do update set bucket=b, used=case when q.bucket=b then q.used+1 else 1 end
  where q.bucket<>b or q.used<cap;
  if not found then raise exception 'Limite atingido. Tente em um minuto.'; end if;
end $$;
revoke all on function telinha.quota from public,anon,authenticated;

create function telinha.room_action(op text, args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  u uuid := auth.uid();
  r telinha.rooms;
  s telinha.seats;
  host boolean;
  msg jsonb := args->'signal';
  kind text := msg->>'type';
  destination uuid;
  peers jsonb;
begin
  if u is null or args is null or jsonb_typeof(args)<>'object' or octet_length(args::text)>32768 then
    raise exception 'Requisição inválida';
  end if;
  if op='create' then
    perform telinha.quota(u,op,5);
    insert into telinha.rooms(owner_id) values(u) returning * into r;
    return jsonb_build_object('id',r.id);
  end if;
  select * into r from telinha.rooms where id=(args->>'id')::uuid and expires>now() for update;
  if not found then return '{"ended":true}'::jsonb; end if;
  host := r.owner_id=u;
  delete from telinha.seats where room=r.id and expires<=now() and status in ('approved','pending');
  if op='join' and not host then
    perform telinha.quota(u,op,12);
    insert into telinha.seats as t(room,viewer) values(r.id,u)
      on conflict(room,viewer) do update set expires=now()+interval '3 minutes'
      where t.status in ('pending','approved') returning * into s;
    if not found then raise exception 'Entrada recusada'; end if;
    perform realtime.send('{}'::jsonb,'sync','telinha:'||r.owner_id,true);
    return jsonb_build_object('generation',s.id,'status',s.status);
  end if;
  if not host or op='signal' then
    select * into s from telinha.seats where room=r.id and id=(args->>'generation')::uuid and (host or viewer=u);
    if not found then return '{"ended":true}'::jsonb; end if;
    if s.status in ('denied','kicked') then return jsonb_build_object('ended',true,'status',s.status); end if;
  end if;
  if op='leave' then
    if host then
      perform realtime.send('{}'::jsonb,'sync','telinha:'||viewer,true) from telinha.seats where room=r.id;
      delete from telinha.rooms where id=r.id;
    else
      delete from telinha.seats where id=s.id;
      perform realtime.send('{}'::jsonb,'sync','telinha:'||r.owner_id,true);
    end if;
    return '{}'::jsonb;
  end if;
  if op='state' then
    if host then
      update telinha.rooms set expires=now()+interval '3 minutes' where id=r.id;
    else
      update telinha.seats set expires=now()+interval '3 minutes' where id=s.id;
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('generation',t.id,'signals',(
      select coalesce(jsonb_agg(m.payload order by m.seq),'[]'::jsonb)
      from (select payload,seq from telinha.signals where seat=t.id and sender<>u order by seq
        offset greatest(0,coalesce((args->'offsets'->>t.id::text)::int,0))) m
    ))),'[]'::jsonb) into peers from telinha.seats t
      where t.room=r.id and t.status='approved' and (host or t.viewer=u);
    return jsonb_build_object('peers',peers,'status',case when host then 'host' else s.status end);
  end if;
  if op='signal' and s.status='approved' then
    if (jsonb_typeof(msg)='object' and jsonb_typeof(msg->'data')='object' and (
      (kind='ice' and jsonb_typeof(msg->'data'->'candidate')='string' and octet_length(msg::text)<=3072)
      or (kind=case when host then 'offer' else 'answer' end and msg->'data'->>'type'=kind
          and jsonb_typeof(msg->'data'->'sdp')='string' and octet_length(msg::text)<=24576)
      or (not host and kind='restart' and msg->'data'='{}'::jsonb and octet_length(msg::text)<128)
    )) is not true then raise exception 'Sinal inválido'; end if;
    if (select count(*) from telinha.signals where seat=s.id and sender=u)>=128 then raise exception 'Limite de sinais'; end if;
    destination := case when host then s.viewer else r.owner_id end;
    insert into telinha.signals(seat,sender,payload) values(s.id,u,msg);
    perform realtime.send(jsonb_build_object('room',r.id,'generation',s.id),'sync','telinha:'||destination,true);
    return '{}'::jsonb;
  end if;
  if op='turn' and ((host and exists(select 1 from telinha.seats where room=r.id and status='approved')) or s.status='approved') then
    perform telinha.quota(u,op,6);
    return '{"allowed":true}'::jsonb;
  end if;
  raise exception 'Acesso negado';
end $$;
revoke all on function telinha.room_action from public,anon;
grant execute on function telinha.room_action to authenticated;
create function public.telinha_room(op text,args jsonb) returns jsonb
language sql security invoker set search_path='' as $$select telinha.room_action(op,args)$$;
revoke all on function public.telinha_room from public,anon;
grant execute on function public.telinha_room to authenticated;

create extension if not exists pg_cron;
select cron.schedule('telinha-expire','* * * * *',$job$
  delete from telinha.rooms where expires<=now();
  delete from telinha.seats where expires<=now() and status in ('pending','approved');
  delete from telinha.quotas where bucket < floor(extract(epoch from now())/60)-60;
$job$);
