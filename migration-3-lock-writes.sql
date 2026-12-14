-- Run once in Supabase > SQL Editor. Safe to run more than once.
-- Belt and braces: nobody signed in through the website can insert, change or delete rows in these tables,
-- even if someone later adds a policy by mistake. Only the Worker (secret key / service role) can write.
-- Reading your own rows still works. Plans can only be changed by the Worker or by you in the dashboard.
revoke insert, update, delete, truncate on public.profiles from anon, authenticated;
revoke insert, update, delete, truncate on public.folders  from anon, authenticated;
revoke insert, update, delete, truncate on public.reels    from anon, authenticated;
