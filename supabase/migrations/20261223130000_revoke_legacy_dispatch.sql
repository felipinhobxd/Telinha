-- Retira o acesso direto à implementação legada de dispatch.
-- A única entrada pública deve ser public.telinha_room -> dispatch_with_add.
-- dispatch_with_add é SECURITY DEFINER e continua podendo chamar dispatch como owner.
revoke all on function telinha.dispatch(text,jsonb) from public, anon, authenticated;
