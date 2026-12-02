-- Piloto "modo sombra" (dez/2026): compara as mensagens de grupo que chegam pela AvisaAPI
-- com as que chegam por um gateway próprio (WuzAPI) ligado ao mesmo número como outro aparelho.
-- Guarda só o id, o grupo, o tipo e os horários: nada de texto, telefone ou foto. Apagado após 14 dias.
create table gateway_sombra (
  source       text not null,               -- 'avisa' ou 'wuzapi'
  msg_id       text not null,
  chat_jid     text not null,
  msg_type     text not null,               -- text, image, location, other
  has_media    boolean not null default false, -- foto chegou com os bytes?
  sent_at      timestamptz,
  received_at  timestamptz not null default now(),
  primary key (source, msg_id)
);
create index gateway_sombra_received on gateway_sombra (received_at);
