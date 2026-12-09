create policy "luna_chart_annotation_sets_service_role_only"
on public.luna_chart_annotation_sets
for all
to service_role
using (true)
with check (true);
