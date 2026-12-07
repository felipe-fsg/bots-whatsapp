-- Limite de check-ins por semana (segunda a domingo) em cada categoria: #ativar treino 5.
-- Nulo (ou 0, ou 7) = vale todos os dias. Substitui o limite fixo de treinos (max_workouts_week), que deixa de ser usado.
alter table splinter_rules add column max_per_week integer check (max_per_week >= 0);
