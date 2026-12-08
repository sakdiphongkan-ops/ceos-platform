-- LUNA Financial Profile PIT Event Study v1
-- Read-only Supabase SQL. No tables are created or modified.
-- Data cutoff: price dataset 2026-12-03; 5 weekly entry/exit windows.
-- Profile score excludes the Value pillar because adequate PIT Value fields are absent.
-- Apply only the earliest clean screening per disclosure; select the latest period
-- actually available before each entry date. All ranks are sector-relative.

with clean0 as (
  select s.symbol,s.disclosure_id,s.created_at,s.confidence,s.metrics,
    d.period_end,d.extraction_status,d.extracted_at,d.raw_metadata,
    greatest(s.created_at,d.extracted_at,
      coalesce(nullif(d.raw_metadata->>'discovered_at','')::timestamptz,s.created_at)) pit_available_at,
    coalesce(s.metrics->>'consolidated_basis',
      d.raw_metadata->'extraction'->>'consolidated_basis') consolidated_text,
    coalesce(s.metrics->'unit_by_sheet','{}'::jsonb) unit_map,
    s.metrics->>'sector' sector,
    s.metrics->'derived' derived
  from public.luna_disclosure_screenings s
  join public.luna_disclosures d on d.id=s.disclosure_id
  where d.extraction_status='EXTRACTED'
    and s.confidence>=0.75
    and coalesce(cardinality(s.missing_fields),0)=0
    and d.period_end in ('2026-06-30','2026-09-30')
),
clean as (
  select *,row_number() over(partition by disclosure_id order by created_at asc) rn
  from clean0
),
events as (
  select symbol,sector,period_end,pit_available_at,
    nullif(derived->>'quarter_profit_yoy_pct','')::numeric profit_yoy,
    nullif(derived->>'quarter_revenue_yoy_pct','')::numeric revenue_yoy,
    nullif(derived->>'quarter_parent_net_margin_pct','')::numeric net_margin,
    nullif(derived->>'current_ratio','')::numeric current_ratio,
    nullif(derived->>'cash_to_current_liabilities','')::numeric cash_cover,
    nullif(derived->>'liabilities_to_equity','')::numeric liab_equity
  from clean
  where rn=1 and consolidated_text='true' and sector is not null
    and not exists(select 1 from jsonb_each_text(unit_map) u
                   where lower(u.value)='unknown')
),
calendar0 as (
  select date,row_number() over(order by date) rn
  from (
    select date from public.luna_research_prices
    where dataset_id='1af83c59-a56f-461f-b03e-f3d04e67e384'
      and date between '2026-10-19' and '2026-12-03'
    group by date having count(*)>=500
  ) d
),
calendar as (
  select *,min(rn) filter(where date>='2026-10-26') over() base_rn
  from calendar0
),
rebalances as (
  select c.date entry_date,c2.date exit_date
  from calendar c join calendar c2 on c2.rn=c.rn+4
  where c.date>='2026-10-26' and (c.rn-c.base_rn)%5=0
),
price_lags as (
  select date,symbol,open,close,adj_close,
    lag(adj_close,1) over(partition by symbol order by date) prev_adj_close,
    lag(adj_close,20) over(partition by symbol order by date) lag20,
    lag(adj_close,120) over(partition by symbol order by date) lag120
  from public.luna_research_prices
  where dataset_id='1af83c59-a56f-461f-b03e-f3d04e67e384'
    and date<='2026-12-03'
),
price_returns as (
  select *,adj_close/nullif(prev_adj_close,0)-1 ret1 from price_lags
),
price_factors as (
  select *,
    adj_close/nullif(lag20,0)-1 mom20,
    adj_close/nullif(lag120,0)-1 mom120,
    stddev_samp(ret1) over(partition by symbol order by date
      rows between 20 preceding and 1 preceding) vol20
  from price_returns
),
snapshots0 as (
  select r.entry_date,r.exit_date,e.*,
    row_number() over(partition by r.entry_date,e.symbol
      order by e.period_end desc,e.pit_available_at desc) latest_for_symbol
  from rebalances r join events e
    on e.pit_available_at < (r.entry_date::timestamp at time zone 'Asia/Bangkok')
),
snapshots as (select * from snapshots0 where latest_for_symbol=1),
ranks0 as (
  select s.*,
    count(*) over(partition by entry_date,sector) sector_n,
    count(profit_yoy) over(partition by entry_date,sector) n_profit,
    count(revenue_yoy) over(partition by entry_date,sector) n_revenue,
    count(net_margin) over(partition by entry_date,sector) n_margin,
    count(current_ratio) over(partition by entry_date,sector) n_current,
    count(cash_cover) over(partition by entry_date,sector) n_cash,
    count(liab_equity) over(partition by entry_date,sector) n_debt,
    count(*) filter(where profit_yoy is null) over(partition by entry_date,sector) null_profit,
    count(*) filter(where revenue_yoy is null) over(partition by entry_date,sector) null_revenue,
    count(*) filter(where net_margin is null) over(partition by entry_date,sector) null_margin,
    count(*) filter(where current_ratio is null) over(partition by entry_date,sector) null_current,
    count(*) filter(where cash_cover is null) over(partition by entry_date,sector) null_cash,
    count(*) filter(where liab_equity is null) over(partition by entry_date,sector) null_debt,
    rank() over(partition by entry_date,sector order by profit_yoy nulls first) rank_profit,
    rank() over(partition by entry_date,sector order by revenue_yoy nulls first) rank_revenue,
    rank() over(partition by entry_date,sector order by net_margin nulls first) rank_margin,
    rank() over(partition by entry_date,sector order by current_ratio nulls first) rank_current,
    rank() over(partition by entry_date,sector order by cash_cover nulls first) rank_cash,
    rank() over(partition by entry_date,sector order by liab_equity nulls first) rank_debt
  from snapshots s
),
features0 as (
  select *,
    case when profit_yoy is not null then
      case when n_profit=1 then 0.5 else (rank_profit-null_profit-1)::numeric/(n_profit-1) end end r_profit,
    case when revenue_yoy is not null then
      case when n_revenue=1 then 0.5 else (rank_revenue-null_revenue-1)::numeric/(n_revenue-1) end end r_revenue,
    case when net_margin is not null then
      case when n_margin=1 then 0.5 else (rank_margin-null_margin-1)::numeric/(n_margin-1) end end r_margin,
    case when current_ratio is not null then
      case when n_current=1 then 0.5 else (rank_current-null_current-1)::numeric/(n_current-1) end end r_current,
    case when cash_cover is not null then
      case when n_cash=1 then 0.5 else (rank_cash-null_cash-1)::numeric/(n_cash-1) end end r_cash,
    case when liab_equity is not null then
      case when n_debt=1 then 0.5 else 1-(rank_debt-null_debt-1)::numeric/(n_debt-1) end end r_debt
  from ranks0
),
profile0 as (
  select *,
    (coalesce(r_profit,0)+coalesce(r_margin,0))/
      nullif((r_profit is not null)::int+(r_margin is not null)::int,0) quality_score,
    r_revenue growth_score,
    (coalesce(r_current,0)+coalesce(r_cash,0)+coalesce(r_debt,0))/
      nullif((r_current is not null)::int+(r_cash is not null)::int+(r_debt is not null)::int,0) safety_score,
    ((r_profit is not null)::int+(r_revenue is not null)::int+(r_margin is not null)::int+
     (r_current is not null)::int+(r_cash is not null)::int+(r_debt is not null)::int) feature_count,
    ((r_current is not null)::int+(r_cash is not null)::int+(r_debt is not null)::int) safety_count
  from features0
),
profile as (
  select *, (0.25*quality_score+0.25*growth_score+0.30*safety_score)/0.80 fp_score
  from profile0
  where sector_n>=8 and quality_score is not null and growth_score is not null
    and safety_score is not null and feature_count>=4 and safety_count>=2
),
priced as (
  select profile.*,pf.mom120,pf.mom20,pf.vol20,
    (ep.open*ep.adj_close/nullif(ep.close,0)) adj_open,
    xp.adj_close exit_adj_close,
    (xp.adj_close/nullif((ep.open*ep.adj_close/nullif(ep.close,0)),0)-1) fwd5
  from profile
  join public.luna_research_prices ep
    on ep.symbol=profile.symbol and ep.date=profile.entry_date
    and ep.dataset_id='1af83c59-a56f-461f-b03e-f3d04e67e384'
  join price_factors pf
    on pf.symbol=profile.symbol and pf.date=(
      select max(d2.date) from public.luna_research_prices d2
      where d2.dataset_id='1af83c59-a56f-461f-b03e-f3d04e67e384'
        and d2.symbol=profile.symbol and d2.date<profile.entry_date)
  join public.luna_research_prices xp
    on xp.dataset_id=ep.dataset_id and xp.symbol=profile.symbol
    and xp.date=profile.exit_date
  where pf.mom120 is not null and pf.mom20 is not null and pf.vol20 is not null
    and ep.open is not null and ep.close is not null and ep.adj_close is not null
),
scores as (
  select *,
    percent_rank() over(partition by entry_date,sector order by mom120) r_mom120,
    1-percent_rank() over(partition by entry_date,sector order by mom20) r_reversal20,
    1-percent_rank() over(partition by entry_date,sector order by vol20) r_lowvol
  from priced
),
blends as (
  select *,
    0.55*fp_score+0.30*r_mom120+0.15*r_reversal20 fp_mom_rev,
    0.65*fp_score+0.20*r_mom120+0.15*r_lowvol fp_defensive,
    0.60*r_mom120+0.25*r_reversal20+0.15*r_lowvol technical_baseline
  from scores
),
ranked as (
  select *,
    row_number() over(partition by entry_date order by fp_score desc,symbol) rn_fp,
    row_number() over(partition by entry_date order by fp_mom_rev desc,symbol) rn_hybrid,
    row_number() over(partition by entry_date order by fp_defensive desc,symbol) rn_defensive,
    row_number() over(partition by entry_date order by technical_baseline desc,symbol) rn_technical,
    count(*) over(partition by entry_date) n
  from blends
),
portfolio as (
  select entry_date,exit_date,'FP_ONLY' strategy,avg(fwd5) gross_return,count(*) picks
  from ranked where rn_fp<=ceil(n*0.20) group by 1,2
  union all
  select entry_date,exit_date,'FP_MOM_REV',avg(fwd5),count(*)
  from ranked where rn_hybrid<=ceil(n*0.20) group by 1,2
  union all
  select entry_date,exit_date,'FP_DEFENSIVE',avg(fwd5),count(*)
  from ranked where rn_defensive<=ceil(n*0.20) group by 1,2
  union all
  select entry_date,exit_date,'TECHNICAL_BASELINE',avg(fwd5),count(*)
  from ranked where rn_technical<=ceil(n*0.20) group by 1,2
  union all
  select entry_date,exit_date,'ALL_ELIGIBLE',avg(fwd5),count(*)
  from ranked group by 1,2
)
select strategy,entry_date,exit_date,picks,gross_return,
  gross_return-0.004 net_20bps_per_side,
  gross_return-0.009 net_45bps_per_side,
  gross_return-0.012 net_60bps_per_side
from portfolio
order by strategy,entry_date;
