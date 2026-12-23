-- Mantém a quota anti-enumeração mesmo quando o código informado não existe.
-- Uma exceção PL/pgSQL aborta a transação RPC inteira e desfaz telinha.quota().
-- Para a operação "add", devolvemos o erro como JSON; o cliente transforma-o em
-- erro visível depois que a transação confirma o contador.
create or replace function telinha.dispatch_with_add(op text,args jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  u uuid := auth.uid();
  other uuid;
begin
  if op is distinct from 'add' then
    return telinha.dispatch(op,args);
  end if;

  if u is null or args is null or jsonb_typeof(args)<>'object' or octet_length(args::text)>32768 then
    raise exception 'Dados inválidos';
  end if;
  if not exists(select 1 from telinha.profiles where uid=u) then
    raise exception 'Salve seu nome primeiro.';
  end if;

  perform telinha.quota(u,'friends',20);
  -- A quota é gravada antes da busca. Como o retorno abaixo não lança exceção,
  -- tentativas com códigos inexistentes também ficam contabilizadas.
  perform telinha.quota(u,'add',10);

  select uid into other
    from telinha.profiles
    where upper(code)=upper(trim(args->>'code')) and uid<>u;

  if other is null then
    return jsonb_build_object('error','Código de amigo inválido.');
  end if;

  insert into telinha.friends(requester,recipient) values (u,other) on conflict do nothing;
  perform realtime.send('{}'::jsonb,'sync','telinha:'||other,true);
  return '{}'::jsonb;
end $$;

revoke all on function telinha.dispatch_with_add(text,jsonb) from public,anon;
grant execute on function telinha.dispatch_with_add(text,jsonb) to authenticated;

-- Mantém o contrato público original: SECURITY INVOKER, somente authenticated.
create or replace function public.telinha_room(op text,args jsonb) returns jsonb
language sql security invoker set search_path='' as $$
  select telinha.dispatch_with_add(op,args)
$$;
revoke all on function public.telinha_room(text,jsonb) from public,anon;
grant execute on function public.telinha_room(text,jsonb) to authenticated;
