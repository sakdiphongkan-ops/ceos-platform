import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

const cors = {
  "Content-Type":"application/json",
  "Cache-Control":"no-store",
  "Access-Control-Allow-Origin":"https://luna.floot.app",
  "Access-Control-Allow-Headers":"authorization,apikey,content-type,x-luna-scheduler",
};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:cors});

function localParts(d=new Date()){
  const p=new Intl.DateTimeFormat("en-US",{timeZone:"Asia/Bangkok",weekday:"short",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).formatToParts(d);
  const get=(t:string)=>p.find(x=>x.type===t)?.value??"";
  return {weekday:get("weekday"),hour:Number(get("hour")),minute:Number(get("minute")),second:Number(get("second"))};
}
function inMarketWindow(){
  const p=localParts();
  const dow=["Mon","Tue","Wed","Thu","Fri"].includes(p.weekday);
  const minutes=p.hour*60+p.minute+p.second/60;
  return dow && ((minutes>=10*60 && minutes<12*60+30) || (minutes>=14*60 && minutes<16*60+30));
}
function tradeDate(){
  return new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Bangkok",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
}
function normalizeSymbolFromScanner(row:any){
  const s=String(row?.s??"").toUpperCase();
  if(s.includes(":")) return s.split(":").pop()!;
  const name=row?.d?.[0];
  return name==null ? null : String(name).toUpperCase();
}
function num(...xs:any[]){
  for(const x of xs){
    const n=Number(x);
    if(Number.isFinite(n)) return n;
  }
  return null;
}
function latestQuotation(raw:any){
  const qs=Array.isArray(raw?.quotations)?raw.quotations:[];
  for(let i=qs.length-1;i>=0;i--){
    const q=qs[i]??{};
    const last=num(q.last,q.close,q.price,q.value);
    if(last!=null && last>0) return {q,last};
  }
  return null;
}
async function fetchSetFallback(symbol:string){
  const url=`https://www.set.or.th/api/set/stock/${encodeURIComponent(symbol)}/chart-quotation?period=1D&accumulated=false`;
  const res=await fetch(url,{
    headers:{
      "accept":"application/json, text/plain, */*",
      "referer":`https://www.set.or.th/th/market/product/stock/quote/${encodeURIComponent(symbol)}/price`,
      "origin":"https://www.set.or.th",
      "user-agent":"Mozilla/5.0 LUNA/1.0",
    }
  });
  if(!res.ok) throw new Error(`SET ${symbol} HTTP ${res.status}`);
  const raw=await res.json();
  const latest=latestQuotation(raw);
  if(!latest) return null;
  const q=latest.q;
  return {
    symbol,
    last:latest.last,
    open:num(q.open),
    high:num(q.high),
    low:num(q.low),
    volume:num(q.volume,q.totalVolume),
    raw:{quotation:q,source:"SET_CHART_1D"}
  };
}

Deno.serve(async(req)=>{
  if(req.method==="OPTIONS") return json({ok:true});
  try{
    const schedulerToken=req.headers.get("x-luna-scheduler") ?? "";
    if(!schedulerToken) return json({ok:false,error:"scheduler token required"},401);
    const auth=await supabase.rpc("luna_validate_scheduler_token",{p_token:schedulerToken});
    if(auth.error || auth.data!==true) return json({ok:false,error:"unauthorized"},401);

    const calendar = await supabase.rpc("luna_is_set_trading_day",{p_trade_date:tradeDate()});
    if(!inMarketWindow() || calendar.error || calendar.data!==true){
      return json({ok:true,status:"OUTSIDE_MARKET_WINDOW",ingested:0,calendar_verified:!calendar.error && calendar.data===true,generated_at:new Date().toISOString()});
    }

    const maint=await supabase.rpc("luna_ensure_intraday_session_open",{p_trade_date:tradeDate()});
    if(maint.error) return json({ok:false,error:"SESSION_MAINTENANCE_FAILED"},500);
    const sessionId=maint.data?.session_id;
    if(!sessionId) return json({ok:true,status:"NO_OPEN_SESSION",maintenance:maint.data,ingested:0});

    const payload={
      columns:["name","close","open","high","low","volume","change","exchange"],
      ignore_unknown_fields:false,
      options:{lang:"en"},
      range:[0,1000],
      sort:{sortBy:"name",sortOrder:"asc",nullsFirst:false},
      preset:"all_stocks"
    };

    const tvRes=await fetch("https://scanner.tradingview.com/thailand/scan",{
      method:"POST",
      headers:{
        "Content-Type":"application/json",
        "Accept":"application/json",
        "Origin":"https://www.tradingview.com",
        "Referer":"https://www.tradingview.com/",
        "User-Agent":"Mozilla/5.0 LUNA/1.0"
      },
      body:JSON.stringify(payload)
    });
    const tvRaw=await tvRes.text();
    if(!tvRes.ok) return json({ok:false,status:"TRADINGVIEW_HTTP_ERROR",http_status:tvRes.status},502);
    const scan=JSON.parse(tvRaw);
    const rows=Array.isArray(scan?.data)?scan.data:[];

    const {data:universe,error:universeError}=await supabase.from("luna_universe").select("symbol,market").eq("is_active",true);
    if(universeError) throw universeError;

    const universeMap=new Map((universe??[]).map((x:any)=>[String(x.symbol).toUpperCase(),x]));
    const ts=new Date().toISOString();
    const candidates:any[]=[];
    const seen=new Set<string>();

    for(const row of rows){
      const symbol=normalizeSymbolFromScanner(row);
      const d=Array.isArray(row?.d)?row.d:[];
      const close=Number(d[1]);
      const open=Number(d[2]);
      const high=Number(d[3]);
      const low=Number(d[4]);
      const volume=Number(d[5]);
      const change=Number(d[6]);
      if(!symbol || seen.has(symbol) || !universeMap.has(symbol) || !Number.isFinite(close) || close<=0) continue;
      seen.add(symbol);
      candidates.push({
        session_id:sessionId,symbol,ts,bid:null,ask:null,last:close,bid_size:null,ask_size:null,
        source:"tradingview-public-screener",
        raw:{exchange:d[7]??null,open,high,low,volume,change,scanner_symbol:row?.s??null,snapshot_ts:ts}
      });
    }

    const missing=(universe??[]).map((x:any)=>String(x.symbol).toUpperCase()).filter(s=>!seen.has(s));
    const fallbackResults:any[]=[];
    const fallbackErrors:any[]=[];
    const concurrency=8;
    for(let i=0;i<missing.length;i+=concurrency){
      const chunk=missing.slice(i,i+concurrency);
      const results=await Promise.all(chunk.map(async symbol=>{
        try{return {symbol,data:await fetchSetFallback(symbol)};}
        catch(error){return {symbol,error:error instanceof Error?error.message:String(error)};}
      }));
      for(const result of results){
        if(result.data){
          const x=result.data;
          seen.add(x.symbol);
          fallbackResults.push({
            session_id:sessionId,symbol:x.symbol,ts,bid:null,ask:null,last:x.last,bid_size:null,ask_size:null,
            source:"set.or.th",
            raw:{...x.raw,open:x.open,high:x.high,low:x.low,volume:x.volume,snapshot_ts:ts}
          });
        }else if(result.error){
          fallbackErrors.push({symbol:result.symbol,error:result.error});
        }
      }
    }

    candidates.push(...fallbackResults);

    const batchSize=100;
    const batches=[];
    for(let i=0;i<candidates.length;i+=batchSize) batches.push(candidates.slice(i,i+batchSize));
    const results=await Promise.all(batches.map(async batch=>{
      const rpc=await supabase.rpc("luna_process_tick_batch",{p_session_id:sessionId,p_ticks:batch});
      if(rpc.error) throw rpc.error;
      return rpc.data;
    }));
    const inserted=results.reduce((n:any,r:any)=>n+Number(r?.inserted??0),0);

    const markets={SET:0,mai:0};
    const sourceCounts:any={};
    for(const row of candidates){
      const m=universeMap.get(row.symbol)?.market;
      if(m==="SET") markets.SET++;
      if(m==="mai") markets.mai++;
      sourceCounts[row.source]=(sourceCounts[row.source]??0)+1;
    }

    const unmatched=(universe?.length??0)-candidates.length;
    await supabase.from("luna_audit_events").insert({
      session_id:sessionId,ts,event_type:"UNIVERSE_SNAPSHOT_INGEST",
      strategy_version:"luna-th1h-v1.4.0-15m-riskgated",
      payload:{
        source:"TRADINGVIEW_PLUS_SET_FALLBACK",
        scanner_rows:rows.length,
        active_universe_size:universe?.length??0,
        matched_symbols:candidates.length,
        unmatched_universe_symbols:unmatched,
        markets,source_counts:sourceCounts,
        fallback_attempted:missing.length,
        fallback_success:fallbackResults.length,
        fallback_error_count:fallbackErrors.length,
        bid_ask_verified:false,
        executable_book:false
      }
    });

    return json({
      ok:true,status:"INGESTED",session_id:sessionId,
      source:"TRADINGVIEW_PLUS_SET_FALLBACK",
      scanner_rows:rows.length,
      active_universe_size:universe?.length??0,
      matched_symbols:candidates.length,
      inserted,markets,source_counts:sourceCounts,
      fallback_attempted:missing.length,
      fallback_success:fallbackResults.length,
      fallback_error_count:fallbackErrors.length,
      unmatched_universe_symbols:unmatched,
      fallback_errors:fallbackErrors.slice(0,20),
      verified_book:false,generated_at:ts
    });
  }catch(e){
    return json({ok:false,error:e instanceof Error?e.message:String(e)},500);
  }
});