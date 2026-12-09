grant select, insert, update
on table public.luna_chart_annotation_sets
to authenticated;

create policy "luna_chart_annotation_sets_owner_select"
on public.luna_chart_annotation_sets
for select
to authenticated
using ((select auth.uid()) = user_id);

create policy "luna_chart_annotation_sets_owner_insert"
on public.luna_chart_annotation_sets
for insert
to authenticated
with check ((select auth.uid()) = user_id);

create policy "luna_chart_annotation_sets_owner_update"
on public.luna_chart_annotation_sets
for update
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);
