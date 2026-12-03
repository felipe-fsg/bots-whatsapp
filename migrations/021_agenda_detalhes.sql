-- Texto detalhado de cada evento da agenda (#detalhar). Opcional.
alter table events add column if not exists details text;
