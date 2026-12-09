-- Restore the server-only annotation access boundary.
-- All browser requests must go through /api/luna/chart-annotations, which
-- verifies getLunaUser() before using the server-only service-role client.

drop policy if exists "luna_chart_annotation_sets_owner_select"
on public.luna_chart_annotation_sets;
drop policy if exists "luna_chart_annotation_sets_owner_insert"
on public.luna_chart_annotation_sets;
drop policy if exists "luna_chart_annotation_sets_owner_update"
on public.luna_chart_annotation_sets;

revoke all on table public.luna_chart_annotation_sets from public, anon, authenticated;

grant select, insert, update, delete
on table public.luna_chart_annotation_sets
to service_role;

drop policy if exists "luna_chart_annotation_sets_service_role_only"
on public.luna_chart_annotation_sets;

create policy "luna_chart_annotation_sets_service_role_only"
on public.luna_chart_annotation_sets
for all
to service_role
using (true)
with check (true);
