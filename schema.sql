-- SendReel database. Paste this whole file into Supabase > SQL Editor > New query > Run. Run it once.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  plan text not null default 'free' check (plan in ('free','pro','premium','studio')),
  storage_used_bytes bigint not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.folders (
  id text primary key,
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  privacy text not null default 'private' check (privacy in ('private','link')),
  created_at timestamptz not null default now()
);

create table if not exists public.reels (
  id text primary key,                       -- also the share-link id
  owner_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  r2_key text not null unique,
  thumb_key text not null,
  size bigint not null,
  type text not null,
  duration_sec integer not null default 0,
  aspect_ratio real not null default 1,
  folder_id text references public.folders(id) on delete set null,   -- deleting a folder moves its reels to Home
  privacy text not null default 'inherit' check (privacy in ('inherit','private','link')),
  allow_download boolean not null default false,
  expires_at timestamptz,
  views integer not null default 0,
  status text not null default 'uploading' check (status in ('uploading','ready')),
  created_at timestamptz not null default now()
);
create index if not exists reels_owner_idx on public.reels(owner_id);
create index if not exists reels_folder_idx on public.reels(folder_id);
create index if not exists reels_status_idx on public.reels(status);
create index if not exists folders_owner_idx on public.folders(owner_id);

-- Row Level Security: signed-in users may READ only their own rows.
-- There are no insert/update/delete policies on purpose: every change goes through the Worker,
-- which checks storage limits first. That also stops anyone from giving themselves a bigger plan.
alter table public.profiles enable row level security;
alter table public.folders  enable row level security;
alter table public.reels    enable row level security;

drop policy if exists "read own profile" on public.profiles;
create policy "read own profile" on public.profiles for select to authenticated using (id = (select auth.uid()));
drop policy if exists "read own folders" on public.folders;
create policy "read own folders" on public.folders for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists "read own reels" on public.reels;
create policy "read own reels" on public.reels for select to authenticated using (owner_id = (select auth.uid()));

-- Counters used by the Worker. Locked so that only the Worker (service role) can call them.
create or replace function public.increment_storage(uid uuid, delta bigint) returns void
language sql security definer set search_path = '' as $$
  update public.profiles set storage_used_bytes = greatest(0, storage_used_bytes + delta) where id = uid;
$$;
create or replace function public.increment_views(reel_id text) returns void
language sql security definer set search_path = '' as $$
  update public.reels set views = views + 1 where id = reel_id;
$$;
revoke execute on function public.increment_storage(uuid, bigint) from public, anon, authenticated;
revoke execute on function public.increment_views(text) from public, anon, authenticated;
grant execute on function public.increment_storage(uuid, bigint) to service_role;
grant execute on function public.increment_views(text) to service_role;

-- Every new sign-up gets a profile row (free plan, 0 bytes used)
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email) on conflict (id) do nothing;
  return new;
end;
$$;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();
