-- Piadas que o bot já contou com #piadas, para não repetir (só grupos sociais).
-- Guarda só o texto da piada (escrito pelo bot), nada de quem pediu. Mantém as últimas 30 por grupo.
create table jokes_told (
  id          bigserial primary key,
  bot_id      uuid not null references bots(id) on delete cascade,
  joke        text not null,
  told_at     timestamptz not null default now()
);
create index jokes_told_bot on jokes_told (bot_id, told_at desc);
