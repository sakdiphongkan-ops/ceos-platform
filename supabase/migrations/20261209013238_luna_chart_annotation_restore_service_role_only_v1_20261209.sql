drop policy if exists "luna_chart_annotation_sets_owner_select" on public.luna_chart_annotation_sets;
drop policy if exists "luna_chart_annotation_sets_owner_insert" on public.luna_chart_annotation_sets;
drop policy if exists "luna_chart_annotation_sets_owner_update" on public.luna_chart_annotation_sets;
revoke select, insert, update on table public.luna_chart_annotation_sets from authenticated;
