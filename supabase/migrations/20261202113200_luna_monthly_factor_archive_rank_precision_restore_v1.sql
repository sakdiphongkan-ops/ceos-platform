-- Rebuild rank-derived numeric fields after restore so JavaScript serialization
-- cannot reduce PostgreSQL NUMERIC precision. Factor rows remain the exact source;
-- rank percentiles and next-month forward return are recomputed deterministically.
CREATE OR REPLACE FUNCTION public.luna_rebuild_monthly_factor_ranks_v1(
  p_dataset_id uuid,
  p_month_end date
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'pg_catalog','private'
AS $function$
DECLARE
  v_factor_rows bigint;
  v_rank_rows bigint;
  v_updated bigint;
BEGIN
  IF p_dataset_id IS NULL OR p_month_end IS NULL THEN
    RAISE EXCEPTION 'DATASET_AND_MONTH_REQUIRED';
  END IF;

  SELECT count(*) INTO v_factor_rows
  FROM private.luna_research_monthly_price_factors_v2
  WHERE dataset_id=p_dataset_id AND month_end=p_month_end AND adj_close>0;

  SELECT count(*) INTO v_rank_rows
  FROM private.luna_research_factor_ranks_v2
  WHERE dataset_id=p_dataset_id AND month_end=p_month_end
    AND rank_version='LUNA_FACTOR_RANKS_V2_20261014';

  IF v_factor_rows<>v_rank_rows THEN
    RAISE EXCEPTION 'RESTORED_RANK_ROW_COUNT_DIFFERS_FROM_FACTOR_ROWS: factors %, ranks %',v_factor_rows,v_rank_rows;
  END IF;

  WITH base AS (
    SELECT dataset_id,symbol,month_end,observation_date,adj_close,mom1,mom3,mom6,mom12,
           high52_ratio,vol20,maxdd60,avg_amount20
    FROM private.luna_research_monthly_price_factors_v2
    WHERE dataset_id=p_dataset_id AND month_end=p_month_end AND adj_close>0
  ),
  r1 AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY mom1) val FROM base WHERE mom1 IS NOT NULL),
  r3 AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY mom3) val FROM base WHERE mom3 IS NOT NULL),
  r6 AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY mom6) val FROM base WHERE mom6 IS NOT NULL),
  r12 AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY mom12) val FROM base WHERE mom12 IS NOT NULL),
  rh AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY high52_ratio) val FROM base WHERE high52_ratio IS NOT NULL),
  rv AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY vol20) val FROM base WHERE vol20 IS NOT NULL),
  rd AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY maxdd60) val FROM base WHERE maxdd60 IS NOT NULL),
  ra AS (SELECT dataset_id,symbol,month_end,percent_rank() OVER(PARTITION BY dataset_id,month_end ORDER BY avg_amount20) val FROM base WHERE avg_amount20 IS NOT NULL),
  computed AS (
    SELECT b.dataset_id,b.symbol,b.month_end,
      r1.val r_mom1,r3.val r_mom3,r6.val r_mom6,r12.val r_mom12,
      rh.val r_high52_ratio,rv.val r_vol20,rd.val r_maxdd60,ra.val r_avg_amount20,
      (n.adj_close/nullif(b.adj_close,0)-1) forward_return
    FROM base b
    LEFT JOIN r1 USING(dataset_id,symbol,month_end)
    LEFT JOIN r3 USING(dataset_id,symbol,month_end)
    LEFT JOIN r6 USING(dataset_id,symbol,month_end)
    LEFT JOIN r12 USING(dataset_id,symbol,month_end)
    LEFT JOIN rh USING(dataset_id,symbol,month_end)
    LEFT JOIN rv USING(dataset_id,symbol,month_end)
    LEFT JOIN rd USING(dataset_id,symbol,month_end)
    LEFT JOIN ra USING(dataset_id,symbol,month_end)
    LEFT JOIN private.luna_research_monthly_price_factors_v2 n
      ON n.dataset_id=b.dataset_id AND n.symbol=b.symbol
     AND n.month_end=(b.month_end+interval '1 month')::date
  )
  UPDATE private.luna_research_factor_ranks_v2 r
  SET r_mom1=c.r_mom1,r_mom3=c.r_mom3,r_mom6=c.r_mom6,r_mom12=c.r_mom12,
      r_high52_ratio=c.r_high52_ratio,r_vol20=c.r_vol20,r_maxdd60=c.r_maxdd60,
      r_avg_amount20=c.r_avg_amount20,forward_return=c.forward_return
  FROM computed c
  WHERE r.dataset_id=c.dataset_id AND r.symbol=c.symbol AND r.month_end=c.month_end
    AND r.rank_version='LUNA_FACTOR_RANKS_V2_20261014';
  GET DIAGNOSTICS v_updated=ROW_COUNT;

  IF v_updated<>v_rank_rows THEN
    RAISE EXCEPTION 'RESTORED_RANK_REBUILD_ROW_COUNT_MISMATCH';
  END IF;

  RETURN jsonb_build_object(
    'ok',true,'status','REBUILT_FROM_EXACT_FACTOR_ROWS',
    'month_end',p_month_end,'factor_rows',v_factor_rows,'rank_rows',v_updated,
    'created_at_preserved',true,'pit_verified',false
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.luna_rebuild_monthly_factor_ranks_v1(uuid,date) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.luna_rebuild_monthly_factor_ranks_v1(uuid,date) TO service_role;
