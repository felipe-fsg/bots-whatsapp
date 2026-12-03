-- Limite de vagas por evento (null = indefinido) e lista de espera de quem confirmou depois de lotar.
alter table events add column if not exists capacity integer check (capacity is null or capacity > 0);
alter table event_attendees add column if not exists waitlist boolean not null default false;
