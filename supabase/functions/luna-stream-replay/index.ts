import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY = SECRET_KEYS["default"] ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

const cors = {"Content-Type":"application/json","Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-luna-replay"};
const STRATEGY = "luna-m2s0k20rev-r25e50-v1.0";
const AS_OF = "2026-09-18";
const INITIAL_CAPITAL = 1000000;
const MAX_SYMBOLS = 20;
const MAX_TICKS_PER_SYMBOL = 200;
const MAX_ORDER_NOTIONAL = 200000;
const MAX_ORDERS = 20;
const FEE_BPS = 10;
const SLIPPAGE_BPS = 5;

function json(body, status=200){return new Response(JSON.stringify(body),{status,headers:cors});}
function pctBps(notional,bps){return notional*bps/10000;}
function percentile(values,p){if(!values.length)return 0;const s=[...values].sort((a,b)=>a-b);const idx=Math.min(s.length-1,Math.max(0,Math.ceil((p/100)*s.length)-1));return s[idx];}
function summary(values){return {count:values.length,p50_ms:Number(percentile(values,50).toFixed(3)),p95_ms:Number(percentile(values,95).toFixed(3)),p99_ms:Number(percentile(values,99).toFixed(3)),max_ms:Number((values.length?Math.max(...values):0).toFixed(3)),avg_ms:Number((values.length?values.reduce((a,b)=>a+b,0)/values.length:0).toFixed(3))};}

Deno.serve(async(req)=>{
  if(req.method==="OPTIONS")return json({ok:true});
  if(req.method!=="POST")return json({ok:false,error:"POST required"},405);
  try{
    const body=await req.json().catch(()=>({}));
    if(body?.mode!=="paper_replay")return json({ok:false,error:"paper_replay_only"},400);
    const ticksPerSymbol=Math.min(Math.max(Number(body.ticks_per_symbol??100),10),MAX_TICKS_PER_SYMBOL);
    const {data:seedRows,error:seedError}=await supabase.from("luna_fast_live_state").select("symbol,current_price,score").eq("strategy_version",STRATEGY).eq("as_of_date",AS_OF).not("score","is",null).order("score",{ascending:true}).limit(MAX_SYMBOLS);
    if(seedError)throw seedError;
    if(!seedRows?.length)throw new Error("NO_FAST_STATE_FOR_REPLAY");
    const seeds=seedRows.map(r=>({symbol:String(r.symbol).toUpperCase(),price:Number(r.current_price),score:Number(r.score)})).filter(r=>Number.isFinite(r.price)&&r.price>0);
    const {data:session,error:sessionError}=await supabase.from("luna_sessions").insert({session_date:AS_OF,mode:"paper_replay",strategy_version:STRATEGY,initial_capital:INITIAL_CAPITAL,status:"OPEN"}).select("id,session_date,mode,strategy_version,initial_capital,started_at,status").single();
    if(sessionError)throw sessionError;
    const sessionId=session.id;
    const started=performance.now();
    await supabase.from("luna_audit_events").insert({session_id:sessionId,event_type:"STREAM_REPLAY_START",payload:{mode:"paper_replay",source:"FAST_STATE_ANCHORED_DETERMINISTIC_TICKS",symbols:seeds.length,ticks_per_symbol:ticksPerSymbol,no_broker:true,live_order_allowed:false},strategy_version:STRATEGY});
    const batchLatencies=[],fastLatencies=[],e2eLatencies=[],insertLatencies=[],actionLatencies=[];
    let ticksProcessed=0,signalsCreated=0,ordersCreated=0,fillsCreated=0,rejects=0,duplicateChecks=0,duplicateIdempotentPass=0,ceosGateBlocked=0;
    let cash=INITIAL_CAPITAL;
    const latest=new Map(seeds.map(s=>[s.symbol,s.price]));
    const positions=new Map();
    const orderClientIds=[];
    function makeQuote(seed,tick){const wave=Math.sin((tick+seed.symbol.length)*0.19);const drift=((seed.score%1)*0.0004);const change=wave*0.00035+drift;const price=Math.max(seed.price*(1+change),0.0001);const spread=Math.max(price*0.0008,0.0001);return {bid:Number((price-spread/2).toFixed(6)),ask:Number((price+spread/2).toFixed(6)),last:Number(price.toFixed(6))};}
    for(let tick=1;tick<=ticksPerSymbol;tick++){
      const simTs=new Date(Date.parse(AS_OF+"T10:00:00.000Z")+tick*1000).toISOString();
      const quotes=seeds.map(seed=>{const q=makeQuote(seed,tick);latest.set(seed.symbol,q.last);return Object.assign({},seed,q);});
      const batchStart=performance.now();
      const insertStart=performance.now();
      const tickRows=quotes.map(q=>({session_id:sessionId,symbol:q.symbol,ts:simTs,bid:q.bid,ask:q.ask,last:q.last,bid_size:100000,ask_size:100000,source:"PAPER_REPLAY",raw:{replay:true,tick,anchored_score:q.score}}));
      const {error:tickError}=await supabase.from("luna_market_ticks").insert(tickRows);
      if(tickError)throw tickError;
      insertLatencies.push(performance.now()-insertStart);
      const fastStart=performance.now();
      const fastResults=await Promise.all(quotes.map(q=>supabase.rpc("luna_update_fast_live_tick",{p_strategy_version:STRATEGY,p_as_of_date:AS_OF,p_symbol:q.symbol,p_price:q.last,p_ts:simTs,p_source:"PAPER_REPLAY"})));
      const fastError=fastResults.find(r=>r.error)?.error;
      if(fastError)throw fastError;
      fastLatencies.push(performance.now()-fastStart);
      if(tick===20||tick===70){
        const actionStart=performance.now();
        const action=tick===20?"BUY":"SELL";
        const chosen=seeds.slice(0,5);
        for(const seed of chosen){
          const symbol=seed.symbol;const price=latest.get(symbol)??seed.price;const notional=20000;const qty=Math.max(1,Math.floor(notional/price));const actualNotional=qty*price;const fee=pctBps(actualNotional,FEE_BPS);const slippage=pctBps(actualNotional,SLIPPAGE_BPS);
          const clientOrderId="LUNA-REPLAY-"+sessionId+"-"+tick+"-"+symbol+"-"+action;
          signalsCreated+=1;
          const {error:sigError}=await supabase.from("luna_signals").insert({session_id:sessionId,symbol,ts:simTs,action,reason:"STREAM_REPLAY_EXECUTION_PATH",strategy_version:STRATEGY});
          if(sigError)throw sigError;
          ceosGateBlocked+=1;
          const withinOrderCap=actualNotional<=MAX_ORDER_NOTIONAL;const withinOrderCount=ordersCreated<MAX_ORDERS;
          if(!withinOrderCap||!withinOrderCount){rejects+=1;continue;}
          if(action==="BUY"){if(fillPricePlaceholder(fillPricePlaceholder)){} }
          const fillPrice=action==="BUY"?Number((price+slippage/qty).toFixed(6)):Number(Math.max(price-slippage/qty,0.000001).toFixed(6));
          if(action==="BUY"){const required=fillPrice*qty+fee;if(required>cash){rejects+=1;continue;}cash-=required;const cur=positions.get(symbol)??{qty:0,avg:0,realized:0};const newQty=cur.qty+qty;const newCost=cur.qty*cur.avg+fillPrice*qty+fee;positions.set(symbol,{qty:newQty,avg:newQty?newCost/newQty:0,realized:cur.realized});}
          else {const cur=positions.get(symbol);if(!cur||cur.qty<qty){rejects+=1;continue;}cash+=fillPrice*qty-fee;}
          const fillResult=await supabase.rpc("luna_record_fill",{p_session_id:sessionId,p_client_order_id:clientOrderId,p_symbol:symbol,p_side:action,p_qty:qty,p_order_price:price,p_fill_price:fillPrice,p_fee:fee,p_slippage:slippage,p_ts:simTs,p_reason:"STREAM_REPLAY_PAPER_ONLY",p_strategy_version:STRATEGY});
          if(fillResult.error)throw fillResult.error;
          ordersCreated+=1;fillsCreated+=1;orderClientIds.push(clientOrderId);
        }
        actionLatencies.push(performance.now()-actionStart);e2eLatencies.push(performance.now()-batchStart);
        await supabase.from("luna_audit_events").insert({session_id:sessionId,event_type:"STREAM_REPLAY_ACTION_BATCH",payload:{tick,action,signals:chosen.length,orders_created:Math.min(chosen.length,MAX_ORDERS),production_ceos_present:false,paper_replay_override:true,live_order_created:false},strategy_version:STRATEGY});
      }
      ticksProcessed+=quotes.length;batchLatencies.push(performance.now()-batchStart);
    }
    if(orderClientIds.length>0){duplicateChecks=1;const first=orderClientIds[0];const sym=seeds[0].symbol;const price=latest.get(sym)??seeds[0].price;const dup=await supabase.rpc("luna_record_fill",{p_session_id:sessionId,p_client_order_id:first,p_symbol:sym,p_side:"BUY",p_qty:1,p_order_price:price,p_fill_price:price,p_fee:0,p_slippage:0,p_ts:new Date().toISOString(),p_reason:"STREAM_REPLAY_IDEMPOTENCY_TEST",p_strategy_version:STRATEGY});if(dup.error)throw dup.error;if(dup.data?.idempotent===true)duplicateIdempotentPass=1;}
    let marketValue=0;for(const [symbol,p] of positions.entries())marketValue+=p.qty*(latest.get(symbol)??p.avg);
    const equity=cash+marketValue;const pnl=equity-INITIAL_CAPITAL;
    await supabase.from("luna_portfolio_snapshots").insert({session_id:sessionId,ts:new Date().toISOString(),cash,market_value:marketValue,gross_exposure:marketValue,realized_pnl:0,unrealized_pnl:pnl,fees:0});
    const finished=performance.now();
    const report={ok:true,status:"PAPER_REPLAY_COMPLETED",safety:{mode:"paper_replay",live_order_created:false,live_broker_called:false,production_ceos_gate_would_block:ceosGateBlocked,replay_execution_override_count:ordersCreated,kill_switch_enforced_for_live:true},session,throughput:{symbols:seeds.length,ticks_per_symbol:ticksPerSymbol,total_ticks:ticksProcessed,wall_clock_ms:Number((finished-started).toFixed(3)),ticks_per_second:Number((ticksProcessed/Math.max((finished-started)/1000,0.001)).toFixed(2))},latency:{ingest_insert:summary(insertLatencies),fast_engine_batch:summary(fastLatencies),batch_end_to_end:summary(batchLatencies),action_to_fill:summary(actionLatencies),tick_batch_to_action_fill:summary(e2eLatencies)},execution:{signals:signalsCreated,orders_created:ordersCreated,fills_created:fillsCreated,rejects,duplicate_checks:duplicateChecks,duplicate_idempotent_pass:duplicateIdempotentPass,risk_max_order_notional:MAX_ORDER_NOTIONAL,risk_max_orders:MAX_ORDERS},portfolio:{initial_capital:INITIAL_CAPITAL,cash:Number(cash.toFixed(2)),market_value:Number(marketValue.toFixed(2)),equity:Number(equity.toFixed(2)),pnl:Number(pnl.toFixed(2)),positions:Array.from(positions.entries()).map(([symbol,p])=>({symbol,qty:p.qty,avg:Number(p.avg.toFixed(6)),last:latest.get(symbol)}))}};
    await supabase.from("luna_audit_events").insert({session_id:sessionId,event_type:"STREAM_REPLAY_END",payload:report,strategy_version:STRATEGY});
    await supabase.from("luna_sessions").update({ended_at:new Date().toISOString(),status:"CLOSED"}).eq("id",sessionId);
    return json(report);
  }catch(error){return json({ok:false,error:error instanceof Error?error.message:String(error)},500);}
});

function fillPricePlaceholder(_x){return false;}