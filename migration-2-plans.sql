-- Run once in Supabase > SQL Editor if you already ran the first schema.sql.
-- Adds the Studio plan to the allowed plan names.
alter table public.profiles drop constraint if exists profiles_plan_check;
alter table public.profiles add constraint profiles_plan_check check (plan in ('free','pro','premium','studio'));
