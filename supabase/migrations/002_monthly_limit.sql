-- Monthly message limit for paid licenses. Run once in the Supabase SQL editor, after 001.

-- NULL = unlimited. Existing licenses stay unlimited until you set a number.
alter table licenses add column if not exists monthly_limit integer;
alter table licenses add column if not exists month_used integer not null default 0;
-- First day (UTC) of the month that month_used counts.
alter table licenses add column if not exists month_start date;

-- Counts one chat message against both limits: the trial total (message_limit) and the monthly limit.
-- The monthly counter starts over on the first message of a new calendar month (UTC).
-- Returns the new total count, or NULL when a limit is reached.
create or replace function consume_message(p_license_key text)
returns integer
language sql
as $$
    with month as (select date_trunc('month', now() at time zone 'utc')::date as start)
    update licenses l
       set month_used    = case when l.month_start is distinct from month.start then 1 else l.month_used + 1 end,
           month_start   = month.start,
           messages_used = l.messages_used + 1
      from month
     where l.license_key = p_license_key
       and (l.message_limit is null or l.messages_used < l.message_limit)
       and (l.monthly_limit is null or l.month_start is distinct from month.start or l.month_used < l.monthly_limit)
    returning l.messages_used;
$$;
