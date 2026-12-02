-- Fail closed when formula evaluators request months that have been
-- archived from the online derived factor/rank panels. Explicit restore is
-- required before old monthly research is evaluated again.
CREATE OR REPLACE FUNCTION private.luna_evaluate_formula_catalog_batch_v2(p_run_id uuid, p_formula_ids integer[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'private'
AS $function$
declare
  v_run private.luna_formula_catalog_eval_runs_v2%rowtype;
  v_formula_count integer := 0;
  v_month_rows bigint := 0;
  v_summary_rows bigint := 0;
  v_total_formulas integer := 0;
  v_evaluated_formulas integer := 0;
begin
  perform private.luna_assert_research_storage_capacity_v1('formula_catalog_eval_batch');
  select * into v_run from private.luna_formula_catalog_eval_runs_v2 where run_id=p_run_id for update;
  if not found then raise exception 'EVALUATION_RUN_NOT_FOUND'; end if;
  PERFORM private.luna_assert_monthly_factor_archive_restored_v1(
    v_run.dataset_id,
    (v_run.signal_start_month - interval '1 month')::date,
    v_run.signal_end_month
  );
  if v_run.status in ('DIAGNOSTIC_COMPLETE','FAILED') then raise exception 'EVALUATION_RUN_ALREADY_FINALIZED'; end if;
  if coalesce(cardinality(p_formula_ids),0)=0 or cardinality(p_formula_ids)>25 then raise exception 'BATCH_FORMULA_IDS_REQUIRED_MAX_25'; end if;
  if exists(select 1 from unnest(p_formula_ids) x where not (x = any(v_run.formula_ids))) then
    raise exception 'BATCH_CONTAINS_FORMULA_NOT_IN_RUN';
  end if;
  if not exists (
    select 1 from private.luna_research_factor_ranks_v2 r
    where r.dataset_id=v_run.dataset_id and r.source_feature_version=v_run.feature_version
      and r.month_end between (v_run.signal_start_month - interval '1 month')::date and v_run.signal_end_month
  ) then raise exception 'FACTOR_RANK_PANEL_MISSING'; end if;

  update private.luna_formula_catalog_eval_runs_v2
  set status='RUNNING',started_at=coalesce(started_at,clock_timestamp()),error=null
  where run_id=p_run_id;

  with run as (
    select * from private.luna_formula_catalog_eval_runs_v2 where run_id=p_run_id
  ),
  formulas as (
    select f.* from public.luna_research_formula_catalog_v2 f
    where f.formula_id=any(p_formula_ids)
  ),
  months as (
    select gs::date month_end from run r
    cross join lateral generate_series(
      (r.signal_start_month - interval '1 month')::date,
      r.signal_end_month, interval '1 month'
    ) gs
  ),
  candidate_scores as (
    select f.formula_id,f.formula_name,mf.month_end,mf.symbol,mf.adj_close,mf.forward_return,
      (
        coalesce((case f.f1 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
          when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
          when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end),0) * coalesce(f.w1,0)
        + coalesce((case f.f2 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
          when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
          when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end),0) * coalesce(f.w2,0)
        + coalesce((case f.f3 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
          when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
          when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end),0) * coalesce(f.w3,0)
        + coalesce((case f.f4 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
          when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
          when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end),0) * coalesce(f.w4,0)
      ) as score
    from formulas f
    join private.luna_research_factor_ranks_v2 mf on mf.dataset_id=v_run.dataset_id
      and mf.source_feature_version=v_run.feature_version
      and mf.month_end between (v_run.signal_start_month - interval '1 month')::date and v_run.signal_end_month
    where mf.adj_close>0
      and (f.f1 is null or case f.f1 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
           when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
           when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end is not null)
      and (f.f2 is null or case f.f2 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
           when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
           when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end is not null)
      and (f.f3 is null or case f.f3 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
           when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
           when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end is not null)
      and (f.f4 is null or case f.f4 when 'mom1' then mf.r_mom1 when 'mom3' then mf.r_mom3 when 'mom6' then mf.r_mom6
           when 'mom12' then mf.r_mom12 when 'high52_ratio' then mf.r_high52_ratio when 'vol20' then mf.r_vol20
           when 'maxdd60' then mf.r_maxdd60 when 'avg_amount20' then mf.r_avg_amount20 else null end is not null)
  ),
  ranked as (
    select c.*,row_number() over(partition by c.formula_id,c.month_end order by c.score desc,c.symbol asc) rn,
      count(*) over(partition by c.formula_id,c.month_end) eligible_candidates
    from candidate_scores c
  ),
  selected as (
    select s.* from ranked s cross join run r where s.rn<=r.top_k
  ),
  selected_counts as (
    select s.formula_id,s.month_end,max(s.formula_name) formula_name,
      max(s.eligible_candidates) eligible_candidates,count(*) selected_count,
      count(*) filter(where s.forward_return is not null) priced_count,
      array_agg(s.symbol order by s.rn) selected_symbols,
      coalesce(array_agg(s.symbol order by s.rn) filter(where s.forward_return is null),'{}'::text[]) missing_return_symbols,
      avg(s.forward_return) filter(where s.forward_return is not null) gross_return
    from selected s group by s.formula_id,s.month_end
  ),
  overlap as (
    select c.formula_id,c.month_end,count(p.symbol)::integer overlap_count
    from selected c
    left join selected p on p.formula_id=c.formula_id and p.symbol=c.symbol
      and p.month_end=(c.month_end - interval '1 month')::date
    group by c.formula_id,c.month_end
  ),
  all_months as (
    select f.formula_id,f.formula_name,m.month_end,
      case when m.month_end between r.train_start and r.train_end then 'TRAIN_DIAGNOSTIC'
           when m.month_end between r.validation_start and r.validation_end then 'VALIDATION_DIAGNOSTIC'
           else 'POSTHOC_DIAGNOSTIC' end fold,
      coalesce(sc.eligible_candidates,0) eligible_candidates,coalesce(sc.selected_count,0) selected_count,
      coalesce(sc.priced_count,0) priced_count,coalesce(sc.selected_symbols,'{}'::text[]) selected_symbols,
      coalesce(sc.missing_return_symbols,'{}'::text[]) missing_return_symbols,sc.gross_return,
      case when m.month_end=r.signal_start_month then 1::numeric
           when sc.selected_count=r.top_k and psc.selected_count=r.top_k
             then greatest(0::numeric,1::numeric-coalesce(o.overlap_count,0)::numeric/r.top_k)
           else null end turnover,
      r.top_k,r.total_cost_bps,r.signal_start_month
    from formulas f cross join months m cross join run r
    left join selected_counts sc on sc.formula_id=f.formula_id and sc.month_end=m.month_end
    left join selected_counts psc on psc.formula_id=f.formula_id and psc.month_end=(m.month_end - interval '1 month')::date
    left join overlap o on o.formula_id=f.formula_id and o.month_end=m.month_end
    where m.month_end>=r.signal_start_month
  ),
  payload as (
    select a.*,
      case when a.selected_count<a.top_k then 'INSUFFICIENT_CANDIDATES'
           when cardinality(a.missing_return_symbols)>0 then 'INCOMPLETE_NEXT_MONTH_RETURN'
           when a.month_end>a.signal_start_month and a.turnover is null then 'INCOMPLETE_TURNOVER'
           when a.gross_return-a.turnover*a.total_cost_bps/10000<=-1 then 'INVALID_NET_RETURN'
           else 'COMPLETED' end status,
      case when a.selected_count=a.top_k and cardinality(a.missing_return_symbols)=0
             and a.turnover is not null and a.gross_return-a.turnover*a.total_cost_bps/10000>-1
        then a.gross_return end gross_value,
      case when a.selected_count=a.top_k and cardinality(a.missing_return_symbols)=0
             and a.turnover is not null and a.gross_return-a.turnover*a.total_cost_bps/10000>-1
        then a.turnover end turnover_value,
      case when a.selected_count=a.top_k and cardinality(a.missing_return_symbols)=0
             and a.turnover is not null and a.gross_return-a.turnover*a.total_cost_bps/10000>-1
        then a.turnover*a.total_cost_bps/10000 end cost_value,
      case when a.selected_count=a.top_k and cardinality(a.missing_return_symbols)=0
             and a.turnover is not null and a.gross_return-a.turnover*a.total_cost_bps/10000>-1
        then a.gross_return-a.turnover*a.total_cost_bps/10000 end net_value,
      case when a.selected_count<a.top_k then 'Fewer than top_k symbols have complete as-of factor values.'
           when cardinality(a.missing_return_symbols)>0 then 'A selected symbol lacks a valid next-calendar-month adjusted close; no rank K+1 substitution was made.'
           when a.month_end>a.signal_start_month and a.turnover is null then 'Previous calendar month has no complete top_k portfolio; turnover is not inferred.'
           when a.gross_return-a.turnover*a.total_cost_bps/10000<=-1 then 'Net monthly return is <= -100%; compounding metrics are rejected.'
           else null end reason
    from all_months a
  )
  insert into private.luna_formula_catalog_eval_monthly_v2 (
    run_id,formula_id,formula_name,month_end,fold,eligible_candidates,selected_count,priced_count,
    selected_symbols,missing_return_symbols,gross_return,turnover,cost_return,net_return,status,reason,evaluated_at
  )
  select p_run_id,p.formula_id,p.formula_name,p.month_end,p.fold,p.eligible_candidates,p.selected_count,p.priced_count,
    p.selected_symbols,p.missing_return_symbols,p.gross_value,p.turnover_value,p.cost_value,p.net_value,p.status,p.reason,now()
  from payload p
  on conflict (run_id,formula_id,month_end) do update set
    formula_name=excluded.formula_name,fold=excluded.fold,eligible_candidates=excluded.eligible_candidates,
    selected_count=excluded.selected_count,priced_count=excluded.priced_count,selected_symbols=excluded.selected_symbols,
    missing_return_symbols=excluded.missing_return_symbols,gross_return=excluded.gross_return,
    turnover=excluded.turnover,cost_return=excluded.cost_return,net_return=excluded.net_return,
    status=excluded.status,reason=excluded.reason,evaluated_at=now();

  get diagnostics v_month_rows = row_count;
  select count(*) into v_formula_count from (
    select distinct formula_id from private.luna_formula_catalog_eval_monthly_v2
    where run_id=p_run_id and formula_id=any(p_formula_ids)
  ) q;

  with run as (
    select * from private.luna_formula_catalog_eval_runs_v2 where run_id=p_run_id
  ),
  formulas as (
    select f.formula_id,f.formula_name from public.luna_research_formula_catalog_v2 f
    where f.formula_id=any(p_formula_ids)
  ),
  fold_defs as (
    select 'TRAIN_DIAGNOSTIC'::text fold,r.train_start start_month,r.train_end end_month from run r
    union all select 'VALIDATION_DIAGNOSTIC',r.validation_start,r.validation_end from run r
    union all select 'POSTHOC_DIAGNOSTIC',r.posthoc_start,r.posthoc_end from run r
  ),
  expected as (
    select f.formula_id,f.formula_name,fd.fold,gs::date month_end
    from formulas f cross join fold_defs fd
    cross join lateral generate_series(fd.start_month,fd.end_month,interval '1 month') gs
  ),
  fold_counts as (
    select e.formula_id,e.formula_name,e.fold,count(*)::integer expected_months,
      count(*) filter(where m.status='COMPLETED')::integer completed_months,
      (count(*)-count(*) filter(where m.status='COMPLETED'))::integer incomplete_months,
      coalesce(jsonb_agg(jsonb_build_object('month',e.month_end,'status',coalesce(m.status,'NOT_EVALUATED'))
        order by e.month_end) filter(where m.status is distinct from 'COMPLETED'),'[]'::jsonb) reasons
    from expected e
    left join private.luna_formula_catalog_eval_monthly_v2 m
      on m.run_id=p_run_id and m.formula_id=e.formula_id and m.month_end=e.month_end
    group by e.formula_id,e.formula_name,e.fold
  ),
  valid_rows as (
    select m.formula_id,m.formula_name,m.fold,m.month_end,m.net_return,m.turnover,m.cost_return,r.initial_capital
    from private.luna_formula_catalog_eval_monthly_v2 m
    join private.luna_formula_catalog_eval_runs_v2 r on r.run_id=m.run_id
    where m.run_id=p_run_id and m.formula_id=any(p_formula_ids) and m.status='COMPLETED' and m.net_return>-1
  ),
  wealth as (
    select v.*,
      v.initial_capital*exp(sum(ln(1+v.net_return)) over(partition by v.formula_id,v.fold order by v.month_end
        rows between unbounded preceding and current row)) as equity
    from valid_rows v
  ),
  path as (
    select w.*,
      greatest(w.initial_capital,max(w.equity) over(partition by w.formula_id,w.fold order by w.month_end
        rows between unbounded preceding and current row)) as peak_equity
    from wealth w
  ),
  metric_values as (
    select formula_id,fold,
      exp(sum(ln(1+net_return))) as wealth_multiple,
      count(*)::integer valid_n,
      avg(net_return) as avg_return,stddev_samp(net_return) as sd_return,
      avg((net_return>0)::integer)*100 as positive_month_pct,
      avg(turnover)*100 as avg_turnover_pct,
      sum(cost_return)*100 as total_cost_drag_pct,
      (array_agg(equity order by month_end desc))[1] as final_equity_baht,
      max(peak_equity-equity) as max_drawdown_baht,
      min(equity/nullif(peak_equity,0)-1)*100 as max_drawdown_pct
    from path group by formula_id,fold
  ),
  summary_payload as (
    select c.formula_id,c.formula_name,c.fold,c.expected_months,c.completed_months,c.incomplete_months,
      (c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12) metrics_valid,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then (mv.wealth_multiple-1)*100 end total_return_pct,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then (power(mv.wealth_multiple,12.0/nullif(mv.valid_n,0))-1)*100 end cagr_pct,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then mv.avg_return/nullif(mv.sd_return,0)*sqrt(12.0) end sharpe,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then ((power(mv.wealth_multiple,12.0/nullif(mv.valid_n,0))-1)*100)/nullif(abs(mv.max_drawdown_pct),0) end calmar,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then mv.max_drawdown_baht end max_drawdown_baht,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then mv.max_drawdown_pct end max_drawdown_pct,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then mv.positive_month_pct end positive_month_pct,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then mv.avg_turnover_pct end avg_turnover_pct,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then mv.total_cost_drag_pct end total_cost_drag_pct,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then mv.final_equity_baht end final_equity_baht,
      case when c.incomplete_months=0 and c.completed_months=c.expected_months and c.expected_months>=12 then 'VALID_DIAGNOSTIC_ONLY' else 'INCOMPLETE_DIAGNOSTIC' end summary_status,
      c.reasons
    from fold_counts c left join metric_values mv on mv.formula_id=c.formula_id and mv.fold=c.fold
  )
  insert into private.luna_formula_catalog_eval_summary_v2 (
    run_id,formula_id,formula_name,fold,expected_months,completed_months,incomplete_months,metrics_valid,
    total_return_pct,cagr_pct,sharpe,calmar,max_drawdown_baht,max_drawdown_pct,positive_month_pct,
    avg_turnover_pct,total_cost_drag_pct,final_equity_baht,summary_status,reasons,computed_at
  )
  select p_run_id,s.formula_id,s.formula_name,s.fold,s.expected_months,s.completed_months,s.incomplete_months,s.metrics_valid,
    s.total_return_pct,s.cagr_pct,s.sharpe,s.calmar,s.max_drawdown_baht,s.max_drawdown_pct,s.positive_month_pct,
    s.avg_turnover_pct,s.total_cost_drag_pct,s.final_equity_baht,s.summary_status,s.reasons,now()
  from summary_payload s
  on conflict (run_id,formula_id,fold) do update set
    formula_name=excluded.formula_name,expected_months=excluded.expected_months,completed_months=excluded.completed_months,
    incomplete_months=excluded.incomplete_months,metrics_valid=excluded.metrics_valid,total_return_pct=excluded.total_return_pct,
    cagr_pct=excluded.cagr_pct,sharpe=excluded.sharpe,calmar=excluded.calmar,max_drawdown_baht=excluded.max_drawdown_baht,
    max_drawdown_pct=excluded.max_drawdown_pct,positive_month_pct=excluded.positive_month_pct,
    avg_turnover_pct=excluded.avg_turnover_pct,total_cost_drag_pct=excluded.total_cost_drag_pct,
    final_equity_baht=excluded.final_equity_baht,summary_status=excluded.summary_status,reasons=excluded.reasons,computed_at=now();

  get diagnostics v_summary_rows = row_count;
  select cardinality(formula_ids) into v_total_formulas from private.luna_formula_catalog_eval_runs_v2 where run_id=p_run_id;
  select count(distinct formula_id) into v_evaluated_formulas from private.luna_formula_catalog_eval_monthly_v2 where run_id=p_run_id;

  update private.luna_formula_catalog_eval_runs_v2
  set status=case when v_evaluated_formulas>=v_total_formulas then 'DIAGNOSTIC_COMPLETE' else 'RUNNING' end,
      finished_at=case when v_evaluated_formulas>=v_total_formulas then clock_timestamp() else null end
  where run_id=p_run_id;

  return jsonb_build_object('ok',true,'run_id',p_run_id,'batch_formula_count',v_formula_count,
    'monthly_rows_upserted',v_month_rows,'fold_summaries_upserted',v_summary_rows,
    'evaluated_formulas_in_run',v_evaluated_formulas,'requested_formula_count',v_total_formulas,
    'run_status',case when v_evaluated_formulas>=v_total_formulas then 'DIAGNOSTIC_COMPLETE' else 'RUNNING' end,
    'not_a_clean_holdout',true,'live_trading_approval',false);
exception when others then
  update private.luna_formula_catalog_eval_runs_v2 set status='FAILED',finished_at=clock_timestamp(),error=sqlerrm where run_id=p_run_id;
  raise;
end;
$function$
;

CREATE OR REPLACE FUNCTION private.luna_evaluate_formula_batch_v2(p_run_id uuid, p_formula_from integer, p_formula_to integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public', 'private'
AS $function$
declare
 v_run private.luna_formula_eval_runs_v2%rowtype;
 v_rows bigint:=0;
 v_done integer:=0;
begin
 select * into v_run from private.luna_formula_eval_runs_v2 where id=p_run_id for update;
 if not found then raise exception 'EVALUATION_RUN_NOT_FOUND'; end if;
 PERFORM private.luna_assert_monthly_factor_archive_restored_v1(
  v_run.dataset_id,
  v_run.formation_start,
  (v_run.formation_end + interval '1 month')::date
 );
 if v_run.status not in ('RUNNING','QUEUED') then raise exception 'EVALUATION_RUN_NOT_OPEN'; end if;
 if p_formula_from<v_run.formula_min or p_formula_to>v_run.formula_max or p_formula_from>p_formula_to then
  raise exception 'BATCH_FORMULA_RANGE_OUTSIDE_RUN';
 end if;

 with formulas as (
  select f.*,
   md5(concat_ws('|',f.formula_id,f.formula_name,f.n_terms,f.f1,f.f2,f.f3,f.f4,f.w1,f.w2,f.w3,f.w4)) as formula_hash,
   jsonb_build_object('formula_id',f.formula_id,'formula_name',f.formula_name,'n_terms',f.n_terms,
    'f1',f.f1,'f2',f.f2,'f3',f.f3,'f4',f.f4,
    'w1',f.w1,'w2',f.w2,'w3',f.w3,'w4',f.w4) as formula_spec,
   greatest(private.luna_factor_maturity_v2(f.f1),private.luna_factor_maturity_v2(f.f2),
            private.luna_factor_maturity_v2(f.f3),private.luna_factor_maturity_v2(f.f4)) as mature_month
  from public.luna_research_formula_catalog_v2 f
  where f.formula_id between p_formula_from and p_formula_to
 ),
 scored_raw as (
  select f.formula_id,f.formula_name,f.formula_hash,f.formula_spec,f.mature_month,
   r.dataset_id,r.symbol,r.month_end,r.adj_close,
   case
    when f.n_terms=1 and f.f1 is not null and f.w1 is not null and f.f2 is null and f.f3 is null and f.f4 is null
     and private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
    then private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w1
    when f.n_terms=2 and f.f1 is not null and f.w1 is not null and f.f2 is not null and f.w2 is not null and f.f3 is null and f.f4 is null
     and private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
     and private.luna_factor_rank_value_v2(f.f2,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
    then private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w1
       + private.luna_factor_rank_value_v2(f.f2,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w2
    when f.n_terms=3 and f.f1 is not null and f.w1 is not null and f.f2 is not null and f.w2 is not null and f.f3 is not null and f.w3 is not null and f.f4 is null
     and private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
     and private.luna_factor_rank_value_v2(f.f2,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
     and private.luna_factor_rank_value_v2(f.f3,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
    then private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w1
       + private.luna_factor_rank_value_v2(f.f2,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w2
       + private.luna_factor_rank_value_v2(f.f3,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w3
    when f.n_terms=4 and f.f1 is not null and f.w1 is not null and f.f2 is not null and f.w2 is not null and f.f3 is not null and f.w3 is not null and f.f4 is not null and f.w4 is not null
     and private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
     and private.luna_factor_rank_value_v2(f.f2,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
     and private.luna_factor_rank_value_v2(f.f3,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
     and private.luna_factor_rank_value_v2(f.f4,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20) is not null
    then private.luna_factor_rank_value_v2(f.f1,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w1
       + private.luna_factor_rank_value_v2(f.f2,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w2
       + private.luna_factor_rank_value_v2(f.f3,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w3
       + private.luna_factor_rank_value_v2(f.f4,r.r_mom1,r.r_mom3,r.r_mom6,r.r_mom12,r.r_high52_ratio,r.r_vol20,r.r_maxdd60,r.r_avg_amount20)*f.w4
    else null
   end as score
  from formulas f
  cross join private.luna_research_factor_ranks_v2 r
  where r.dataset_id=v_run.dataset_id
   and r.rank_version=v_run.rank_version
   and r.month_end between v_run.formation_start and v_run.formation_end
 ),
 eligible as (select * from scored_raw where score is not null),
 ranked as (
  select e.*,row_number() over(partition by e.formula_id,e.month_end order by e.score desc,e.symbol asc) rn,
   count(*) over(partition by e.formula_id,e.month_end)::integer eligible_count
  from eligible e
 ),
 eligible_counts as (
  select formula_id,month_end,max(eligible_count)::integer eligible_candidates
  from ranked group by formula_id,month_end
 ),
 picks as (select * from ranked where rn<=v_run.top_k),
 selection_agg as (
  select formula_id,month_end,count(*)::integer selected_count,array_agg(symbol order by rn) selected_symbols
  from picks group by formula_id,month_end
 ),
 forward_rows as (
  select p.formula_id,p.month_end,p.symbol,p.adj_close current_adj,nxt.adj_close next_adj,
   case when p.adj_close>0 and nxt.adj_close>0 then nxt.adj_close/p.adj_close-1 end forward_return
  from picks p
  left join private.luna_research_monthly_price_factors_v2 nxt
   on nxt.dataset_id=v_run.dataset_id and nxt.symbol=p.symbol
   and nxt.month_end=(p.month_end+interval '1 month')::date
   and nxt.feature_version=v_run.feature_version
 ),
 return_agg as (
  select formula_id,month_end,count(*)::integer selected_count,
   count(forward_return)::integer valid_return_count,avg(forward_return) gross_return
  from forward_rows group by formula_id,month_end
 ),
 axes as (
  select f.formula_id,f.formula_name,f.formula_hash,f.formula_spec,f.mature_month,m.month_end
  from formulas f
  cross join (
   select distinct month_end from private.luna_research_factor_ranks_v2
   where dataset_id=v_run.dataset_id and rank_version=v_run.rank_version
    and month_end between v_run.formation_start and v_run.formation_end
  ) m
 ),
 combined0 as (
  select a.formula_id,a.formula_name,a.formula_hash,a.formula_spec,a.mature_month,a.month_end,
   coalesce(ec.eligible_candidates,0) eligible_candidates,
   coalesce(sa.selected_count,0) selected_count,
   coalesce(ra.valid_return_count,0) valid_return_count,
   coalesce(sa.selected_symbols,'{}'::text[]) selected_symbols,
   case when ra.valid_return_count=v_run.top_k and ra.selected_count=v_run.top_k then ra.gross_return end gross_return,
   lag(a.month_end) over(partition by a.formula_id order by a.month_end) prev_month,
   lag(sa.selected_symbols) over(partition by a.formula_id order by a.month_end) prev_symbols,
   lag(coalesce(sa.selected_count,0)) over(partition by a.formula_id order by a.month_end) prev_selected_count,
   case when a.month_end<a.mature_month then 'WARMUP'
    when coalesce(ec.eligible_candidates,0)<v_run.top_k or coalesce(sa.selected_count,0)<v_run.top_k then 'BLOCKED_INSUFFICIENT_CANDIDATES'
    when coalesce(ra.valid_return_count,0)<v_run.top_k then 'BLOCKED_MISSING_FORWARD_PRICE'
    else 'COMPLETE' end base_status
  from axes a
  left join eligible_counts ec on ec.formula_id=a.formula_id and ec.month_end=a.month_end
  left join selection_agg sa on sa.formula_id=a.formula_id and sa.month_end=a.month_end
  left join return_agg ra on ra.formula_id=a.formula_id and ra.month_end=a.month_end
 ),
 combined as (
  select c0.*,
   lag(c0.base_status) over(partition by c0.formula_id order by c0.month_end) prev_status,
   count(*) filter(where c0.base_status<>'WARMUP') over(
    partition by c0.formula_id order by c0.month_end rows between unbounded preceding and 1 preceding
   ) prior_live_months
  from combined0 c0
 ),
 final_rows as (
  select c.*,
   case
    when c.base_status<>'COMPLETE' then c.base_status
    when coalesce(c.prior_live_months,0)=0 then 'COMPLETE'
    when c.prev_month=(c.month_end-interval '1 month')::date and c.prev_status='COMPLETE' and c.prev_selected_count=v_run.top_k then 'COMPLETE'
    else 'BLOCKED_FEATURE_GAP'
   end final_status,
   case
    when c.base_status<>'COMPLETE' then null
    when coalesce(c.prior_live_months,0)=0 then 1::numeric
    when c.prev_month=(c.month_end-interval '1 month')::date and c.prev_status='COMPLETE' and c.prev_selected_count=v_run.top_k
      then 1-cardinality(array(select unnest(c.selected_symbols) intersect select unnest(c.prev_symbols)))::numeric/v_run.top_k
    else null
   end computed_turnover
  from combined c
 )
 insert into private.luna_formula_eval_monthly_v2(
  run_id,dataset_id,formula_id,formula_name,formula_hash,formula_spec,formation_month,return_month,
  eligible_candidates,selected_count,valid_return_count,selected_symbols,gross_return,turnover,net_return,status,reason,evaluated_at
 )
 select p_run_id,v_run.dataset_id,c.formula_id,c.formula_name,c.formula_hash,c.formula_spec,
  c.month_end,(c.month_end+interval '1 month')::date,c.eligible_candidates,c.selected_count,
  c.valid_return_count,c.selected_symbols,
  case when c.final_status='COMPLETE' then c.gross_return end,
  c.computed_turnover,
  case when c.final_status='COMPLETE' and c.computed_turnover is not null
   then c.gross_return-c.computed_turnover*v_run.cost_bps/10000 end,
  c.final_status,
  case
   when c.base_status='WARMUP' then 'INSUFFICIENT_LOOKBACK_HISTORY; NOT A FAILURE'
   when c.base_status='BLOCKED_INSUFFICIENT_CANDIDATES' then 'FACTOR_COVERAGE_OR_FORMULA_SPEC_INCOMPLETE; NO RANK K+1 SUBSTITUTION'
   when c.base_status='BLOCKED_MISSING_FORWARD_PRICE' then 'ONE_OR_MORE_SELECTED_SYMBOLS_HAVE_NO_VALID_NEXT_MONTH_ADJUSTED_CLOSE'
   when c.final_status='BLOCKED_FEATURE_GAP' then 'PRIOR_MATURE_MONTH_NOT_COMPLETE; CONTINUOUS_EQUITY_PATH_BLOCKED'
   when coalesce(c.prior_live_months,0)=0 then 'FIRST_VALID_BASKET; TURNOVER_ASSUMED_100_PERCENT'
   else null
  end,
  now()
 from final_rows c
 on conflict(run_id,formula_id,formation_month) do update set
  formula_name=excluded.formula_name,formula_hash=excluded.formula_hash,formula_spec=excluded.formula_spec,
  return_month=excluded.return_month,eligible_candidates=excluded.eligible_candidates,
  selected_count=excluded.selected_count,valid_return_count=excluded.valid_return_count,
  selected_symbols=excluded.selected_symbols,gross_return=excluded.gross_return,
  turnover=excluded.turnover,net_return=excluded.net_return,status=excluded.status,
  reason=excluded.reason,evaluated_at=now();

 get diagnostics v_rows=row_count;
 select count(distinct formula_id) into v_done from private.luna_formula_eval_monthly_v2 where run_id=p_run_id;
 update private.luna_formula_eval_runs_v2 set
  completed_formulas=v_done,
  total_monthly_rows=(select count(*) from private.luna_formula_eval_monthly_v2 where run_id=p_run_id),
  status=case when v_done>=v_run.total_formulas then 'COMPLETED' else 'RUNNING' end,
  ended_at=case when v_done>=v_run.total_formulas then now() else null end
 where id=p_run_id;

 return jsonb_build_object('ok',true,'run_id',p_run_id,'formula_from',p_formula_from,'formula_to',p_formula_to,
  'upserted_rows',v_rows,'completed_formulas',v_done,'total_formulas',v_run.total_formulas,
  'status',case when v_done>=v_run.total_formulas then 'COMPLETED' else 'RUNNING' end,
  'research_only',true,'pit_verified',false,'holdout_certified',false);
end;
$function$
;
