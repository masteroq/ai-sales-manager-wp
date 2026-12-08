-- Server-side message quota and one-active-license-per-domain.
-- Run once in the Supabase SQL editor.

alter table licenses add column if not exists messages_used integer not null default 0;
-- NULL = paid (unlimited). A number = trial with that many messages.
alter table licenses add column if not exists message_limit integer;

-- Old rows may have duplicates: check with
--   select store_id, count(*) from licenses where status = 'active' and store_id is not null group by 1 having count(*) > 1;
create unique index if not exists licenses_active_store_id_key
    on licenses (store_id)
    where store_id is not null and status = 'active';

create unique index if not exists licenses_license_key_key on licenses (license_key);

-- Counts one chat message. Returns the new count, or NULL when the limit is reached.
create or replace function consume_message(p_license_key text)
returns integer
language sql
as $$
    update licenses
       set messages_used = messages_used + 1
     where license_key = p_license_key
       and (message_limit is null or messages_used < message_limit)
    returning messages_used;
$$;
