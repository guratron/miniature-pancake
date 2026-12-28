-- Gimålistan: databas, behörigheter och fotolagring.
-- Klistra in hela filen i Supabase → SQL Editor och kör. Går att köra om.
-- Grundregel: utan inloggning, eller med ett konto som inte finns i members,
-- går det inte att läsa eller skriva någonting.

create table if not exists public.members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  name    text not null unique check (length(name) between 1 and 40)
);

create table if not exists public.tasks (
  id         text primary key check (id ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
  title      text not null check (length(trim(title)) between 1 and 200),
  category   text not null default 'Övrigt' check (length(category) between 1 and 40),
  assignee   text references public.members (name) on update cascade on delete set null,
  notes      text not null default '' check (length(notes) <= 5000),
  every      int  check (every between 1 and 120),
  unit       text check (unit in ('day', 'week', 'month', 'year')),
  anchor     text not null default 'done' check (anchor in ('done', 'fixed')),
  due        date,
  start_on   date,    -- fast datum som schemat räknas från; ändras inte när man skjuter upp
  done_on    date,
  deleted    boolean not null default false,
  rev        int not null default 1,
  base       jsonb,   -- läget vid senaste synken med repot; skrivs bara av synken
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((every is null) = (unit is null)),
  check (every is null or (due is not null and done_on is null)),
  check (every is null or anchor = 'done' or start_on is not null)
);

-- Historik: utfört, anteckningar och foton.
create table if not exists public.entries (
  id         uuid primary key default gen_random_uuid(),
  task_id    text not null references public.tasks (id) on delete cascade,
  kind       text not null check (kind in ('done', 'note', 'photo')),
  body       text not null default '' check (length(body) <= 5000),
  on_date    date not null default current_date,
  prev_due   date,
  next_due   date,
  photo_path text unique,
  user_id    uuid references public.members (user_id) on delete set null,
  deleted    boolean not null default false,
  created_at timestamptz not null default now(),
  check ((kind = 'photo') = (photo_path is not null))
);
create index if not exists entries_task on public.entries (task_id, created_at desc);

-- Logg över allt som görs i appen. Skrivs av triggers, läses av synken.
create table if not exists public.events (
  id        bigint generated always as identity primary key,
  at        timestamptz not null default now(),
  user_id   uuid,
  tbl       text not null,
  row_id    text not null,
  op        text not null,
  old       jsonb,
  new       jsonb,
  synced    boolean not null default false
);

-- Feedback på själva appen, med sammanhanget den skrevs i.
create table if not exists public.feedback (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid references public.members (user_id) on delete set null,
  body       text not null check (length(trim(body)) between 1 and 5000),
  context    jsonb not null default '{}' check (pg_column_size(context) <= 65536),
  photo_path text unique,
  status     text not null default 'ny' check (status in ('ny', 'klar', 'avvisad')),
  reply      text,
  created_at timestamptz not null default now()
);

-- Manualer. Filerna ligger i den privata lagringen "manuals".
create table if not exists public.manuals (
  id         text primary key check (id ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
  title      text not null check (length(trim(title)) between 1 and 200),
  model      text not null default '' check (length(model) <= 200),
  status     text not null default 'saknas' check (status in ('finns', 'saknas', 'utdaterad')),
  note       text not null default '' check (length(note) <= 5000),
  file_path  text,
  file_size  bigint,
  deleted    boolean not null default false,
  rev        int not null default 1,
  base       jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Röstmeddelanden som väntar på att tolkas vid nästa synk.
create table if not exists public.voice (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid references public.members (user_id) on delete set null,
  audio_path text not null unique,
  seconds    int not null default 0,
  created_at timestamptz not null default now()
);

-- Feedback kan vara inspelad i stället för skriven.
alter table public.feedback add column if not exists audio_path text unique;
alter table public.feedback drop constraint if exists feedback_body_check;
alter table public.feedback add constraint feedback_body_check
  check (length(body) <= 5000 and (length(trim(body)) >= 1 or audio_path is not null));

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members where user_id = (select auth.uid()));
$$;

create or replace function public.touch_task() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.rev := old.rev + 1;
  new.updated_at := now();
  return new;
end $$;

create or replace function public.log_event() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  -- Synken har ingen användare och ska inte loggas som något ni gjort.
  if auth.uid() is null then return null; end if;
  insert into public.events (user_id, tbl, row_id, op, old, new)
  values (auth.uid(), tg_table_name, new.id::text, lower(tg_op),
          case when tg_op = 'UPDATE' then to_jsonb(old) - 'base' end,
          to_jsonb(new) - 'base');
  return null;
end $$;

drop trigger if exists touch on public.tasks;
create trigger touch before update on public.tasks
  for each row execute function public.touch_task();
drop trigger if exists log on public.tasks;
create trigger log after insert or update on public.tasks
  for each row execute function public.log_event();
drop trigger if exists log on public.entries;
create trigger log after insert or update on public.entries
  for each row execute function public.log_event();

drop trigger if exists touch on public.manuals;
create trigger touch before update on public.manuals
  for each row execute function public.touch_task();
drop trigger if exists log on public.manuals;
create trigger log after insert or update on public.manuals
  for each row execute function public.log_event();

-- Bocka av. p_rev skyddar mot att ni båda bockar av samma sak samtidigt.
create or replace function public.complete_task(p_id text, p_rev int, p_on date, p_note text default '')
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  t public.tasks;
  step interval;
  nxt date;
  k int := 0;
  eid uuid;
begin
  if not public.is_member() then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_on is null or p_on > current_date + 1 or p_on < current_date - 3660 then
    raise exception 'bad date' using errcode = '22023';
  end if;
  select * into t from public.tasks where id = p_id and not deleted for update;
  if not found or t.rev <> p_rev or t.done_on is not null then
    raise exception 'changed' using errcode = 'P0001';
  end if;
  if t.every is not null then
    step := make_interval(
      years => case when t.unit = 'year' then t.every else 0 end,
      months => case when t.unit = 'month' then t.every else 0 end,
      weeks => case when t.unit = 'week' then t.every else 0 end,
      days => case when t.unit = 'day' then t.every else 0 end);
    if t.anchor = 'done' then
      nxt := (p_on + step)::date;
    else
      loop
        nxt := (t.start_on + step * k)::date;
        exit when nxt > greatest(p_on, t.due);
        k := k + 1;
      end loop;
    end if;
    update public.tasks set due = nxt where id = p_id;
  else
    update public.tasks set done_on = p_on where id = p_id;
  end if;
  insert into public.entries (task_id, kind, body, on_date, prev_due, next_due, user_id)
  values (p_id, 'done', coalesce(p_note, ''), p_on, t.due, nxt, auth.uid())
  returning id into eid;
  return eid;
end $$;

-- Ångra en avbockning. Datumet återställs bara om ingen ändrat det sedan dess.
create or replace function public.undo_done(p_entry uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare e public.entries;
begin
  if not public.is_member() then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into e from public.entries where id = p_entry and kind = 'done' and not deleted for update;
  if not found then return; end if;
  update public.entries set deleted = true where id = p_entry;
  if e.next_due is null then
    update public.tasks set done_on = null
      where id = e.task_id and every is null and done_on = e.on_date;
  else
    update public.tasks set due = e.prev_due
      where id = e.task_id and every is not null and due = e.next_due;
  end if;
end $$;

-- Behörigheter
alter table public.members enable row level security;
alter table public.tasks   enable row level security;
alter table public.entries enable row level security;
alter table public.events  enable row level security;
alter table public.feedback enable row level security;
alter table public.manuals enable row level security;
alter table public.voice   enable row level security;

revoke all on public.members, public.tasks, public.entries, public.events, public.feedback, public.manuals, public.voice from anon, authenticated;
grant all on public.members, public.tasks, public.entries, public.events, public.feedback, public.manuals, public.voice to service_role;
grant select on public.members, public.entries to authenticated;
grant select on public.tasks to authenticated;
grant insert (id, title, category, assignee, notes, every, unit, anchor, due, start_on) on public.tasks to authenticated;
grant update (title, category, assignee, notes, every, unit, anchor, due, start_on, done_on, deleted) on public.tasks to authenticated;
grant insert (id, task_id, kind, body, on_date, photo_path, user_id) on public.entries to authenticated;
grant update (deleted) on public.entries to authenticated;
grant select on public.feedback to authenticated;
grant insert (id, body, context, photo_path, audio_path, user_id) on public.feedback to authenticated;

grant select on public.manuals to authenticated;
grant insert (id, title, model, status, note, file_path, file_size) on public.manuals to authenticated;
grant update (title, model, status, note, file_path, file_size, deleted) on public.manuals to authenticated;
grant select, delete on public.voice to authenticated;
grant insert (id, audio_path, seconds, user_id) on public.voice to authenticated;

drop policy if exists read on public.members;
create policy read on public.members for select to authenticated using ((select public.is_member()));
drop policy if exists read on public.tasks;
create policy read on public.tasks for select to authenticated using ((select public.is_member()));
drop policy if exists add on public.tasks;
create policy add on public.tasks for insert to authenticated with check ((select public.is_member()));
drop policy if exists edit on public.tasks;
create policy edit on public.tasks for update to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));
drop policy if exists read on public.entries;
create policy read on public.entries for select to authenticated using ((select public.is_member()));
drop policy if exists add on public.entries;
create policy add on public.entries for insert to authenticated
  with check ((select public.is_member()) and user_id = (select auth.uid()) and kind in ('note', 'photo'));
-- Avbockningar ångras bara via undo_done, så att datumet följer med.
drop policy if exists edit on public.entries;
create policy edit on public.entries for update to authenticated
  using ((select public.is_member()) and kind in ('note', 'photo'))
  with check ((select public.is_member()) and kind in ('note', 'photo'));

drop policy if exists read on public.feedback;
create policy read on public.feedback for select to authenticated using ((select public.is_member()));
drop policy if exists add on public.feedback;
create policy add on public.feedback for insert to authenticated
  with check ((select public.is_member()) and user_id = (select auth.uid()));

drop policy if exists read on public.manuals;
create policy read on public.manuals for select to authenticated using ((select public.is_member()));
drop policy if exists add on public.manuals;
create policy add on public.manuals for insert to authenticated with check ((select public.is_member()));
drop policy if exists edit on public.manuals;
create policy edit on public.manuals for update to authenticated
  using ((select public.is_member())) with check ((select public.is_member()));
drop policy if exists read on public.voice;
create policy read on public.voice for select to authenticated using ((select public.is_member()));
drop policy if exists add on public.voice;
create policy add on public.voice for insert to authenticated
  with check ((select public.is_member()) and user_id = (select auth.uid()));
drop policy if exists remove on public.voice;
create policy remove on public.voice for delete to authenticated using ((select public.is_member()));

revoke execute on all functions in schema public from public, anon;
grant execute on function public.is_member(), public.complete_task(text, int, date, text), public.undo_done(uuid) to authenticated;

-- Håller gratisprojektet vaket. Lämnar inte ut någon data.
create or replace function public.ping() returns int language sql set search_path = '' as 'select 1';
revoke execute on function public.ping() from public;
grant execute on function public.ping() to anon, authenticated;

-- Privat fillagring: foton (3 MB), manualer (50 MB) och röstmeddelanden (10 MB).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('photos', 'photos', false, 3145728, array['image/jpeg']),
  ('manuals', 'manuals', false, 52428800, array['application/pdf']),
  ('voice', 'voice', false, 10485760, array['audio/mp4', 'audio/webm'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists huslistan_read on storage.objects;
create policy huslistan_read on storage.objects for select to authenticated
  using (bucket_id in ('photos', 'manuals', 'voice') and (select public.is_member()));
drop policy if exists huslistan_add on storage.objects;
create policy huslistan_add on storage.objects for insert to authenticated
  with check (bucket_id in ('photos', 'manuals', 'voice') and (select public.is_member()));
drop policy if exists huslistan_remove on storage.objects;
create policy huslistan_remove on storage.objects for delete to authenticated
  using (bucket_id = 'voice' and (select public.is_member()));
