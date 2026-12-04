-- Quem saiu do grupo (LGPD): depois de 48 h fora, o bot apaga os dados pessoais da pessoa naquele grupo
-- (aniversário, Instagram, estado civil, orientação, contagens, presença em eventos...).
-- Se a pessoa voltar antes disso, a linha some e nada é apagado.
create table departed_members (
  bot_id      uuid not null references bots(id) on delete cascade,
  member_key  text not null,              -- 8 últimos dígitos do telefone (ou o LID, se o telefone não for conhecido)
  left_at     timestamptz not null default now(),
  primary key (bot_id, member_key)
);
