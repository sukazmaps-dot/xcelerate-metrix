-- Apply after deploying and testing the server-based workspace. No browser direct reads.
begin;
do $$ declare t text; begin
  foreach t in array array['reps','skus','outlets','plan_items','outlet_sku_categories','field_events','model_report','supervisors'] loop
    execute format('drop policy if exists %I on public.%I', 'public_read_'||t,t);
    execute format('revoke select on public.%I from anon, authenticated',t);
  end loop;
end $$;
commit;
