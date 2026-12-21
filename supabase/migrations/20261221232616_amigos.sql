create table telinha.profiles (
  uid uuid primary key references auth.users on delete cascade,
  code text unique default substr(replace(gen_random_uuid()::text,'-',''),1,12),
  name text not null check (length(trim(name)) between 1 and 32 and name !~ '[[:cntrl:]]'),
  photo text not null default '' check (photo='' or (length(photo)<=24576 and photo ~ '^data:image/jpeg;base64,[A-Za-z0-9+/]+=*$'))
);
create table telinha.friends (
  requester uuid not null references telinha.profiles on delete cascade,
  recipient uuid not null references telinha.profiles on delete cascade,
  accepted boolean not null default false,
  check (requester<>recipient),
  primary key(requester,recipient)
);
create unique index one_friendship on telinha.friends(least(requester,recipient),greatest(requester,recipient));
alter table telinha.profiles enable row level security;
alter table telinha.friends enable row level security;
revoke all on telinha.profiles,telinha.friends from public, anon, authenticated;

-- Replace the exposed entry point atomically. Only the internal dispatcher calls room_action.
revoke all on function telinha.room_action from authenticated;
create function telinha.dispatch(op text,args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  u uuid := auth.uid();
  other uuid;
  r telinha.rooms;
  s telinha.seats;
  result jsonb;
  people jsonb;
begin
  if u is null or args is null or jsonb_typeof(args)<>'object' or octet_length(args::text)>32768 then
    raise exception 'Dados inválidos';
  end if;
  if op='profile' then
    perform telinha.quota(u,op,15);
    insert into telinha.profiles(uid,name,photo) values(u,trim(args->>'name'),coalesce(args->>'photo',''))
      on conflict(uid) do update set name=excluded.name,photo=excluded.photo;
    return '{}'::jsonb;
  end if;
  if op='contacts' then
    select jsonb_agg(jsonb_build_object('name',p.name,'photo',p.photo,'code',p.code,
      'state',case when f.accepted then 'friend' when f.recipient=u then 'incoming' else 'outgoing' end,
      'room',case when f.accepted then (select id from telinha.rooms where owner_id=p.uid and expires>now() order by expires desc limit 1) end))
      into people from telinha.friends f join telinha.profiles p on p.uid=case when f.recipient=u then f.requester else f.recipient end
      where u in (f.requester,f.recipient);
    return jsonb_build_object('me',(select to_jsonb(p)-'uid' from telinha.profiles p where uid=u),'friends',coalesce(people,'[]'));
  end if;
  if not exists(select 1 from telinha.profiles where uid=u) then raise exception 'Salve seu nome primeiro.'; end if;
  if op in ('add','accept','remove') then
    perform telinha.quota(u,'friends',20);
    select uid into other from telinha.profiles where code=lower(trim(args->>'code')) and uid<>u;
    if other is null then raise exception 'Código de amigo inválido.'; end if;
    if op='add' then
      insert into telinha.friends(requester,recipient) values (u,other) on conflict do nothing;
    elsif op='accept' then
      update telinha.friends set accepted=true where requester=other and recipient=u;
    else
      delete from telinha.friends where (requester=u and recipient=other) or (recipient=u and requester=other);
    end if;
    perform realtime.send('{}'::jsonb,'sync','telinha:'||other,true);
    return '{}'::jsonb;
  end if;
  if op in ('approve','deny','kick','join') then
    select * into r from telinha.rooms where id=(args->>'id')::uuid and expires>now() for update;
    if not found then return '{"ended":true}'::jsonb; end if;
    delete from telinha.seats where room=r.id and expires<=now() and status in ('pending','approved');
    if op='join' then
      -- A new browser peer must never replay the previous SDP after reload.
      delete from telinha.seats where room=r.id and viewer=u and status in ('approved','pending');
      if (select count(*) from telinha.seats where room=r.id and status='pending')>=16 then raise exception 'Fila cheia.'; end if;
    else
      if r.owner_id<>u then raise exception 'Acesso negado'; end if;
      select * into s from telinha.seats where room=r.id and id=(args->>'generation')::uuid;
      if not found or s.status<>(case when op='kick' then 'approved' else 'pending' end) then
        raise exception 'Pedido expirado.';
      end if;
      if op='approve' and (select count(*) from telinha.seats where room=r.id and status='approved')>=4 then
        raise exception 'A sala já tem quatro espectadores.';
      end if;
      update telinha.seats set status=case op when 'approve' then 'approved' when 'kick' then 'kicked' else 'denied' end,
        expires=now()+interval '3 minutes' where id=s.id;
      delete from telinha.signals where seat=s.id;
      perform realtime.send('{}'::jsonb,'sync','telinha:'||s.viewer,true);
      return '{}'::jsonb;
    end if;
  end if;
  result := telinha.room_action(op,args);
  if op='state' and result->>'status'='host' then
    select jsonb_agg(jsonb_build_object('name',p.name,'code',p.code,'photo',p.photo,
      'generation',t.id,'status',t.status) order by t.id) into people
    from telinha.seats t join telinha.profiles p on p.uid=t.viewer
    where t.room=(args->>'id')::uuid and t.status in ('pending','approved');
    result := result || jsonb_build_object('people',coalesce(people,'[]'));
  end if;
  return result;
end $$;
revoke all on function telinha.dispatch from public,anon;
grant execute on function telinha.dispatch to authenticated;
create or replace function public.telinha_room(op text,args jsonb) returns jsonb
language sql security invoker set search_path='' as $$select telinha.dispatch(op,args)$$;
