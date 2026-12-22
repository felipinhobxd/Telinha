-- Endurecimento (hardening) da camada de dados do Telinha.
-- 1) Codigo de amigo: 16 caracteres de alfabeto sem caracteres ambiguos
--    (sem I/L/O/0/1), ~80 bits de entropia, com unicidade verificada contra
--    telinha.profiles em laco de retry. Codigos antigos de 12 hex deixam de ser
--    GERADOS (nao ha dados de producao a preservar); os existentes continuam
--    validos, pois a busca passou a ignorar maiusculas/minusculas.
--    O formato das respostas da RPC nao muda (o cliente so exibe/copiar o codigo).
-- 2) Anti-enumeracao: quota dedicada para convites de amizade ('add'),
--    reutilizando o padrao telinha.quota ja usado nas demais operacoes.
-- 3) delete_account: comentario LGPD documentando a limitacao de auth.users.
-- 4) Comentario esclarecedor no limite de espectadores (anfitriao + ate 4 amigos,
--    conforme README) — apenas comentario, a condicao NAO muda.
-- Nenhuma policy, tabela, grant de tabela ou job de cron existente e alterado.

-- Gerador de codigo de amigo: SECURITY DEFINER para poder checar unicidade em
-- telinha.profiles (o restante do schema e fechado para o publico).
-- Deriva 16 simbolos de um UUID (gen_random_uuid, criptograficamente aleatorio,
-- mesmo padrao do default anterior): cada byte do UUID vira um indice no
-- alfabeto de 31 letras via modulo.
create or replace function telinha.new_code() returns text
language plpgsql security definer set search_path='' as $$
declare
  alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  hex text;
  cand text;
  i int;
begin
  loop
    hex := replace(gen_random_uuid()::text,'-','');
    cand := '';
    for i in 0..15 loop
      cand := cand || substr(alphabet,
        1 + (('x' || substr(hex, 2*i+1, 2))::bit(8)::int % length(alphabet)), 1);
    end loop;
    -- Colisao e praticamente impossivel (~2^-80 por tentativa), mas o laco garante.
    exit when not exists(select 1 from telinha.profiles where upper(code) = cand);
  end loop;
  return cand;
end $$;
revoke all on function telinha.new_code from public,anon,authenticated;

-- Novos perfis passam a receber o codigo longo; perfis existentes mantem o seu.
alter table telinha.profiles alter column code set default telinha.new_code();

-- Indice de unicidade case-insensitive: sustenta a checagem do gerador e a busca
-- por codigo (upper(code)) na adicao de amigos. O unique simples em code ja existe.
create unique index if not exists telinha_profiles_code_ci on telinha.profiles(upper(code));

-- Substituicao atomica do dispatcher (mesmo padrao das migracoes anteriores),
-- mantendo SECURITY DEFINER, search_path vazio e o mesmo formato de resposta.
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
    -- LGPD/exclusao de conta: esta operacao remove TODOS os dados pessoais do
    -- usuario (perfil com nome, foto e codigo; amizades em cascata; salas propias;
    -- assentos; filas de quota), anonimizando sua presenca no banco.
    -- A linha correspondente em auth.users NAO pode ser apagada via SQL comum:
    -- isso exige a service key (Supabase Admin API, auth.admin.deleteUser),
    -- disponivel apenas em backend confiavel. Sem a purga administrativa, resta
    -- somente o uid opaco, sem nenhum dado pessoal associado (documentado no README).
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
    if op='add' then
      -- Anti-enumeracao: adivinhar codigos de amigo nao pode ser barato.
      -- Limite dedicado de 10 convites por minuto por uid, contando TENTATIVAS
      -- (a quota e consumida antes da busca), reutilizando o padrao telinha.quota.
      perform telinha.quota(u,'add',10);
    end if;
    -- Busca case-insensitive: aceita o codigo novo (16 caracteres, maiusculas) e o
    -- antigo (12 hex, minusculas) colados ou transcritos em qualquer caixa.
    select uid into other from telinha.profiles where upper(code)=upper(trim(args->>'code')) and uid<>u;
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
      -- Limite por sessao (README): o anfitriao NAO ocupa assento; seats 'approved'
      -- contam apenas ESPECTADORES, logo ">= 4" garante anfitriao + ate 4 amigos
      -- simultaneos. NAO alterar a condicao.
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
