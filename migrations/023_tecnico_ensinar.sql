-- /ensinar: solução gravada direto por um sênior, sem pergunta de técnico antes.
alter table tecnico_cards drop constraint if exists tecnico_cards_status_check;
alter table tecnico_cards add constraint tecnico_cards_status_check
  check (status in ('nao_revisada', 'revisada_correta', 'corrigida', 'acrescentada', 'ensinada', 'lixeira'));
alter table tecnico_cards add column if not exists ensinada boolean not null default false;
