-- Conversas privadas (fora de grupo) vão para outro sistema, por exemplo o Portal do Funcionário.
-- Independe do forward_url, que continua valendo para os grupos sem bot.
alter table wa_connections add column private_forward_url text;
