create table public.luna_chart_annotation_sets (
  user_id uuid not null references auth.users(id) on delete cascade,
  symbol text not null check (symbol ~ '^[A-Z0-9]{2,12}$'),
  market text not null default 'SET' check (market in ('SET', 'mai')),
  interval text not null check (interval in ('1m', '5m', '15m', '60m')),
  drawings jsonb not null default '[]'::jsonb,
  schema_version smallint not null default 1 check (schema_version = 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint luna_chart_annotation_sets_pkey primary key (user_id, symbol, interval),
  constraint luna_chart_annotation_sets_drawings_array check (
    case
      when jsonb_typeof(drawings) = 'array'
      then jsonb_array_length(drawings) <= 300 and pg_column_size(drawings) <= 262144
      else false
    end
  )
);

comment on table public.luna_chart_annotation_sets is
  'User-owned chart drawings for LUNA. Not a source of signals or trade execution.';
comment on column public.luna_chart_annotation_sets.drawings is
  'Validated time/price anchored annotations, schema version 1.';

alter table public.luna_chart_annotation_sets enable row level security;
revoke all on table public.luna_chart_annotation_sets from public, anon, authenticated;
grant select, insert, update, delete on table public.luna_chart_annotation_sets to service_role;
