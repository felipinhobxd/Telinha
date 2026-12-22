-- Confirmacao (ACK) e limpeza da sinalizacao.
-- Cada fluxo de sinais (assento, remetente) tem exatamente um leitor: o outro lado do assento.
-- O leitor informa um offset cumulativo; o servidor remove os prefixos confirmados e passa a
-- limitar o tamanho da fila PENDENTE (nao o historico), evitando travar transmissoes longas.

alter table telinha.seats add column if not exists host_acked int not null default 0;
alter table telinha.seats add column if not exists viewer_acked int not null default 0;
alter table telinha.signals add column if not exists created_at timestamptz not null default now();
create index if not exists telinha_signals_stream on telinha.signals(seat,sender,seq);
create index if not exists telinha_signals_created on telinha.signals(created_at);

create or replace function telinha.room_action(op text,args jsonb) returns jsonb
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
    if exists(select 1 from telinha.seats where room=r.id and viewer=u and status='kicked') then
      raise exception 'Você foi removido desta sala.';
    end if;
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
      -- Leitura primeiro: offsets sao cumulativos e host_acked ainda guarda o prefixo ja compactado.
      select coalesce(jsonb_agg(jsonb_build_object('generation',t.id,'signals',(
        select coalesce(jsonb_agg(payload order by seq),'[]'::jsonb)
        from (select payload,seq from telinha.signals
          where seat=t.id and sender<>u
          order by seq offset greatest(0,coalesce((args->'offsets'->>t.id::text)::int,0)-t.host_acked)) m
      ))),'[]'::jsonb) into peers from telinha.seats t
        where t.room=r.id and t.status='approved';
      -- Compactacao: remove o prefixo confirmado pelo anfitriao e avanca host_acked.
      with previous as (
        select t.id as seat_id,t.host_acked as old_acked,
          greatest(t.host_acked,coalesce((args->'offsets'->>t.id::text)::int,0)) as new_acked
        from telinha.seats t
        where t.room=r.id and t.status='approved'
          and coalesce((args->'offsets'->>t.id::text)::int,0)>t.host_acked
      ), ranked as (
        select g.seq from (
          select seq,seat,row_number() over (partition by seat,sender order by seq)-1 as pos
          from telinha.signals where seat in (select seat_id from previous) and sender<>u
        ) g join previous p on p.seat_id=g.seat
        where g.pos < p.new_acked-p.old_acked
      ), bump as (
        update telinha.seats t set host_acked=p.new_acked from previous p where t.id=p.seat_id
      )
      delete from telinha.signals where seq in (select seq from ranked);
    else
      select coalesce(jsonb_agg(jsonb_build_object('generation',t.id,'signals',(
        select coalesce(jsonb_agg(payload order by seq),'[]'::jsonb)
        from (select payload,seq from telinha.signals
          where seat=t.id and sender<>u
          order by seq offset greatest(0,coalesce((args->'offsets'->>t.id::text)::int,0)-t.viewer_acked)) m
      ))),'[]'::jsonb) into peers from telinha.seats t
        where t.room=r.id and t.status='approved' and t.viewer=u;
      with previous as (
        select t.id as seat_id,t.viewer_acked as old_acked,
          greatest(t.viewer_acked,coalesce((args->'offsets'->>t.id::text)::int,0)) as new_acked
        from telinha.seats t
        where t.id=s.id and t.status='approved'
          and coalesce((args->'offsets'->>t.id::text)::int,0)>t.viewer_acked
      ), ranked as (
        select g.seq from (
          select seq,seat,row_number() over (partition by seat,sender order by seq)-1 as pos
          from telinha.signals where seat in (select seat_id from previous) and sender<>u
        ) g join previous p on p.seat_id=g.seat
        where g.pos < p.new_acked-p.old_acked
      ), bump as (
        update telinha.seats t set viewer_acked=p.new_acked from previous p where t.id=p.seat_id
      ), refresh as (
        update telinha.seats set expires=now()+interval '3 minutes' where id=s.id
      )
      delete from telinha.signals where seq in (select seq from ranked);
    end if;
    return jsonb_build_object('peers',peers,'status',case when host then 'host' else s.status end);
  end if;
  if op='signal' and s.status='approved' then
    if (jsonb_typeof(msg)='object' and jsonb_typeof(msg->'data')='object' and (
      (kind='ice' and jsonb_typeof(msg->'data'->'candidate')='string' and octet_length(msg::text)<=3072)
      or (kind=case when host then 'offer' else 'answer' end and msg->'data'->>'type'=kind
          and jsonb_typeof(msg->'data'->'sdp')='string' and octet_length(msg::text)<=24576)
      or (not host and kind='restart' and msg->'data'='{}'::jsonb and octet_length(msg::text)<128)
    )) is not true then raise exception 'Sinal inválido'; end if;
    -- Limite sobre a fila pendente: prefixos confirmados ja foram removidos pela leitura.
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
revoke all on function telinha.room_action from public,anon,authenticated;

create or replace function telinha.dispatch(op text,args jsonb) returns jsonb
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
  if op='delete_account' then
    -- Remove perfil (cascata em amizades), salas propias, assentos e filas de quota.
    -- A identidade anonima do Auth permanece ate purga administrativa (documentado no README).
    perform telinha.quota(u,op,3);
    perform realtime.send('{}'::jsonb,'sync','telinha:'||x.friend,true) from (
      select case when f.recipient=u then f.requester else f.recipient end as friend
      from telinha.friends f where u in (f.requester,f.recipient)
    ) x;
    delete from telinha.rooms where owner_id=u;
    delete from telinha.seats where viewer=u;
    delete from telinha.quotas where uid=u;
    delete from telinha.profiles where uid=u;
    return '{}'::jsonb;
  end if;
  if op='profile' then
    perform telinha.quota(u,op,15);
    begin
      insert into telinha.profiles(uid,name,photo) values(u,trim(args->>'name'),coalesce(args->>'photo',''))
        on conflict(uid) do update set name=excluded.name,photo=excluded.photo;
    exception
      when not_null_violation then raise exception 'Digite um nome.';
      when check_violation then raise exception 'Nome (1 a 32 caracteres) ou foto muito grande.';
    end;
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
      -- Assentos negados sao liberados para nova tentativa; expulsos continuam bloqueados.
      delete from telinha.seats where room=r.id and viewer=u and status in ('approved','pending','denied');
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

-- Limpeza periodica reforçada: sinais velhos nao confirmados pertencem a assentos ja expirados.
create extension if not exists pg_cron;
do $$ begin
  if exists (select 1 from cron.job where jobname='telinha-expire') then
    perform cron.unschedule('telinha-expire');
  end if;
end $$;
select cron.schedule('telinha-expire','* * * * *',$job$
  delete from telinha.signals where created_at < now() - interval '30 minutes';
  delete from telinha.rooms where expires<=now();
  delete from telinha.seats where expires<=now() and status in ('pending','approved');
  delete from telinha.quotas where bucket < floor(extract(epoch from now())/60)-60;
$job$);
