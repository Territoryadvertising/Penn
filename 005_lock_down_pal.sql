-- PAL Suite: lock every table to signed-in users (run once in Supabase > SQL Editor)
-- BEFORE running: Authentication > Sign In / Providers > turn OFF "Allow new users to sign up",
-- so only accounts you create yourself can sign in.
-- What it does: turns on Row Level Security for every table in the public schema
-- and adds one rule per table: signed-in users can read and write, nobody else can.
-- The QuickBooks token tables are skipped on purpose (no one but the function may read them).

do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public'
           and tablename not in ('qb_connection', 'qb_oauth_state')
  loop
    execute format('alter table public.%I enable row level security', t.tablename);
    if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = t.tablename and policyname = 'pal_signed_in_all') then
      execute format('create policy pal_signed_in_all on public.%I for all to authenticated using (true) with check (true)', t.tablename);
    end if;
    execute format('revoke all on public.%I from anon', t.tablename);
  end loop;
end $$;

-- Check: every table should now say rowsecurity = true
select tablename, rowsecurity from pg_tables where schemaname = 'public' order by tablename;
