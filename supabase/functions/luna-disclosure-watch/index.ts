import { createClient } from "npm:@supabase/supabase-js@2";
const url=Deno.env.get("SUPABASE_URL")!;
const keys=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")??"{}");
const key=keys["default"]??Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const db=createClient(url,key);
const base="https://market.sec.or.th/public/idisc/en/Viewmore/fs-full";
const json=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:{"content-type":"application/json","cache-control":"no-store"}});
async function hash(s:string){const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s));return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("");}
async function auth(req:Request){
 const sched=req.headers.get("x-luna-scheduler");
 if(sched){
  const r=await db.rpc("luna_validate_disclosure_scheduler_token",{p_token:sched});
  if(!r.error&&r.data===true){
   const rate=await db.rpc("luna_security_rate_limit",{p_bucket_key:"disclosure-watch-scheduler:"+await hash(sched),p_limit:30,p_window_seconds:60});
   return !rate.error&&rate.data?.allowed===true;
  }
 }
 const agent=req.headers.get("x-luna-agent");
 if(agent){
  const agentHash=await hash(agent);
  const r=await db.from("luna_agent_credentials").select("credential_id").eq("sha256_hash",agentHash).eq("enabled",true).eq("credential_scope","general").limit(1);
  if(!r.error&&r.data?.length){
   const rate=await db.rpc("luna_security_rate_limit",{p_bucket_key:"disclosure-watch-agent:"+agentHash,p_limit:30,p_window_seconds:60});
   return !rate.error&&rate.data?.allowed===true;
  }
 }
 const bearer=(req.headers.get("authorization")??"").replace(/^Bearer\s+/i,"");
 return !!key&&bearer===key;
}
function plain(s:string){return s.replace(/<[^>]+>/g," ").replace(/&nbsp;/g," ").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/\s+/g," ").trim();}
async function finishQueueTask(taskId:string,workerId:string,status:string,errorText:string|null,metadata:Record<string,unknown>={}){
 const {data,error}=await db.rpc("luna_finish_screening_task",{p_task_id:taskId,p_worker_id:workerId,p_status:status,p_error:errorText,p_metadata:metadata});
 return error?{ok:false,error:error.message}:{ok:true,status:data?.status??status};
}
function links(html:string,page:string){const out:{url:string,title:string}[]=[];const re=/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;let m:RegExpExecArray|null;while((m=re.exec(html))){try{const u=new URL(m[1].replace(/&amp;/g,"&"),page);const t=plain(m[2]);if(!/^https?:$/.test(u.protocol)||!/(^|\.)sec\.or\.th$/i.test(u.hostname))continue;if(/financial|statement|md.?a|download|document|report|\.pdf|\.zip|\.xlsx/i.test(u.href+" "+t))out.push({url:u.href,title:t.slice(0,300)});}catch{}}return [...new Map(out.map(x=>[x.url,x])).values()];}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return json({ok:true});
 if(!await auth(req))return json({ok:false,error:"unauthorized"},401);
 if(req.method!=="POST")return json({ok:false,error:"POST required"},405);
 let runId:string|null=null;
 try{
  const body=await req.json().catch(()=>({}));const limit=Math.min(20,Math.max(1,Number(body.limit??10)));
  const workerId="sec-disclosure-watch-v1";
  const {data:claimed,error:claimError}=await db.rpc("luna_claim_screening_tasks_by_type",{p_worker_id:workerId,p_task_type:"SEC_DISCLOSURE_DISCOVERY",p_limit:limit});
  if(claimError)throw new Error("WORK_QUEUE_CLAIM_FAILED:"+claimError.message);
  const tasks=(claimed??[]) as any[];
  if(tasks.length===0)return json({ok:true,queue_empty:true,task_type:"SEC_DISCLOSURE_DISCOVERY",checked:0,results:[]});
  const chosen=tasks.map((t:any)=>String(t.symbol));
  const taskBySymbol=new Map(tasks.map((t:any)=>[String(t.symbol),t]));
  const {data:universe,error:ue}=await db.from("luna_universe").select("symbol").eq("is_active",true);if(ue)throw new Error("UNIVERSE_READ_FAILED:"+ue.message);
  const universeCount=(universe??[]).length;
  const {data:run,error:re}=await db.from("luna_disclosure_runs").insert({status:"RUNNING",source:"SEC_PUBLIC_IDISC",source_status:"PENDING",symbols_seen:chosen.length,metadata:{limit,universe_count:universeCount,queue_worker:workerId,task_type:"SEC_DISCLOSURE_DISCOVERY"}}).select("id").single();if(re)throw new Error("RUN_CREATE_FAILED:"+re.message);runId=run.id;
  let okN=0,failN=0,linkN=0,newN=0;const results:any[]=[];
  for(const symbol of chosen){
   const page=base+"?searchSymbol="+encodeURIComponent(symbol);const now=new Date().toISOString();
   try{
    const resp=await fetch(page,{headers:{"user-agent":"LUNA-Disclosure-Research/1.0","accept":"text/html,application/xhtml+xml"},signal:AbortSignal.timeout(15000)});
    const html=await resp.text();if(!resp.ok)throw new Error("SEC_HTTP_"+resp.status);
    if(!/Financial Statement|Financial Statements|งบการเงิน/i.test(html))throw new Error("SEC_PAGE_UNRECOGNIZED");
    const found=links(html,page).filter(x=>/\.zip(?:$|[?#])/i.test(x.url)&&/FIN\d{8}/i.test(x.url)).sort((a,b)=>{const d=u=>{const m=u.match(/FIN(\d{2})(\d{2})(20\d{2})/i);return m?Date.UTC(Number(m[3]),Number(m[2])-1,Number(m[1])):0;};return d(b.url)-d(a.url)||b.url.localeCompare(a.url);}).slice(0,1);let added=0;
    for(const x of found){
     const {data:exists}=await db.from("luna_disclosures").select("id").eq("source","SEC_PUBLIC_IDISC").eq("source_url",x.url).limit(1);
     if(exists?.length)continue;
     const {error}=await db.from("luna_disclosures").upsert({source:"SEC_PUBLIC_IDISC",symbol,source_url:x.url,title:x.title||"SEC disclosure candidate",source_hash:await hash(x.url),raw_metadata:{listing_page:page,discovered_at:now,metadata_only:true},extraction_status:"PENDING"},{onConflict:"source,source_url",ignoreDuplicates:true});
     if(!error){added++;newN++;}
    }
    const {data:pendingDoc,error:pendingDocError}=await db.from("luna_disclosures").select("id,source_url,created_at").eq("symbol",symbol).eq("extraction_status","PENDING").ilike("source_url","%.zip%").order("created_at",{ascending:false}).limit(1).maybeSingle();
    if(pendingDocError)throw new Error("PENDING_DISCLOSURE_LOOKUP_FAILED:"+pendingDocError.message);
    if(pendingDoc){
     const task:any=taskBySymbol.get(symbol);
     const {error:queueInsertError}=await db.from("luna_screening_work_queue").upsert({symbol,market:task?.market??null,task_type:"FINANCIAL_EXTRACTION",run_date:(new Date(Date.now()+7*60*60*1000)).toISOString().slice(0,10),priority:25,status:"PENDING",available_at:new Date().toISOString(),metadata:{source:"SEC_PUBLIC_IDISC",disclosure_id:pendingDoc.id,source_url:pendingDoc.source_url,queued_at:now}},{onConflict:"symbol,task_type,run_date",ignoreDuplicates:true});
     if(queueInsertError)throw new Error("FINANCIAL_EXTRACTION_QUEUE_FAILED:"+queueInsertError.message);
    }
    linkN+=found.length;okN++;
    await db.from("luna_disclosure_symbol_state").upsert({symbol,last_checked_at:now,last_success_at:now,status:added>0?"REVIEW_REQUIRED":"NO_NEW_DATA",consecutive_errors:0,last_error:null,updated_at:now},{onConflict:"symbol"});
    const task:any=taskBySymbol.get(symbol);const queueUpdate=task?await finishQueueTask(task.id,workerId,"COMPLETED",null,{http_status:resp.status,links_found:found.length,new_links:added,checked_at:now,discovery_completed:true}):null;
    results.push({symbol,status:added>0?"NEW_DOCUMENTS_FOUND":"NO_NEW_DATA",queue_status:queueUpdate,http_status:resp.status,links_found:found.length,new_links:added,page_url:page});
   }catch(e){failN++;const msg=e instanceof Error?e.message:String(e);const prior:any=await db.from("luna_disclosure_symbol_state").select("consecutive_errors").eq("symbol",symbol).maybeSingle();await db.from("luna_disclosure_symbol_state").upsert({symbol,last_checked_at:now,status:"ERROR",consecutive_errors:Number(prior.data?.consecutive_errors??0)+1,last_error:msg.slice(0,500),updated_at:now},{onConflict:"symbol"});const task:any=taskBySymbol.get(symbol);const queueUpdate=task?await finishQueueTask(task.id,workerId,"FAILED",msg.slice(0,1500),{failed_at:now}):null;results.push({symbol,status:"ERROR",queue_status:queueUpdate,error:msg,page_url:page});}
  }
  const status=failN===0?"COMPLETED":okN===0?"FAILED":"PARTIAL";
  await db.from("luna_disclosure_runs").update({finished_at:new Date().toISOString(),status,source_status:okN?"REACHABLE":"UNAVAILABLE",symbols_seen:chosen.length,filings_seen:linkN,filings_new:newN,error_code:failN?"SYMBOL_FETCH_FAILURES":null,error_detail:failN?results.filter(x=>x.status==="ERROR").map(x=>x.symbol+":"+x.error).join("; ").slice(0,3000):null,metadata:{limit,universe_count:universeCount,queue_worker:workerId,task_type:"SEC_DISCLOSURE_DISCOVERY",successful_symbols:okN,failed_symbols:failN,limitations:["metadata discovery only","financial values not extracted","not a trade signal"]}}).eq("id",runId);
  return json({ok:failN===0,run_id:runId,status,universe_count:universeCount,checked:chosen.length,successful_symbols:okN,failed_symbols:failN,links_found:linkN,new_links:newN,results,limitations:["Only candidate links are discovered; financial values are not yet parsed or validated.","No trade signals or orders are generated."]},okN?200:502);
 }catch(e){const msg=e instanceof Error?e.message:String(e);if(runId)await db.from("luna_disclosure_runs").update({finished_at:new Date().toISOString(),status:"FAILED",source_status:"ERROR",error_code:"WORKER_ERROR",error_detail:msg.slice(0,3000)}).eq("id",runId);return json({ok:false,error:msg},500);}
});