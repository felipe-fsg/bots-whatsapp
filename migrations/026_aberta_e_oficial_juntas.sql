-- A competição aberta (monitoramento de treinos) e a competição oficial podem rodar ao mesmo tempo.
-- A mesma foto vira um check-in em cada uma delas.

drop index splinter_one_active_challenge;
create unique index splinter_one_active_challenge on splinter_challenges (bot_id, open_mode) where status = 'ativo';

alter table splinter_checkins drop constraint splinter_checkins_provider_msg_id_key;
create unique index splinter_checkins_msg on splinter_checkins (challenge_id, provider_msg_id);
create index splinter_checkins_by_msg on splinter_checkins (provider_msg_id);
