-- #remover e #facão do desafio fitness: o participante sai (active = false), mas o histórico fica.
-- saida diz por quê: 'removido' (#remover) ou 'facao' (#facão). Nulo = está na competição ou nunca saiu.
alter table splinter_participants add column saida text check (saida in ('removido', 'facao'));
