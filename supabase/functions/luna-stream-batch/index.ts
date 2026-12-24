import { createClient } from "npm:@supabase/supabase-js@2";
const url=Deno.env.get("SUPABASE_URL")!;
const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const supabase=createClient(url,key);
const bootAt=performance.now();
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json","Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization,apikey,content-type"}});
Deno.serve(async(req)=>{
  const handlerAt=performance.now();
  if(req.method==="OPTIONS") return json({ok:true});
  if(req.method!=="POST") return json({error:"POST required"},405);
  try{
    const body=await req.json();
    if(!body?.session_id||!Array.isArray(body.ticks)) return json({error:"session_id and ticks[] required"},400);
    if(body.ticks.length<1||body.ticks.length>100) return json({error:"batch size must be 1..100"},400);
    const rpcStart=performance.now();
    const {data,error}=await supabase.rpc("luna_process_tick_batch",{p_session_id:body.session_id,p_ticks:body.ticks});
    const rpc_ms=performance.now()-rpcStart;
    const handler_ms=performance.now()-handlerAt;
    const boot_age_ms=handlerAt-bootAt;
    if(error) return json({ok:false,error:{message:error.message,code:error.code},metrics:{rpc_ms,handler_ms,boot_age_ms,batch_size:body.ticks.length}},400);
    return json({...((data??{ok:true}) as Record<string,unknown>),metrics:{rpc_ms,handler_ms,boot_age_ms,batch_size:body.ticks.length}});
  }catch(e){
    return json({ok:false,error:e instanceof Error?e.message:String(e),metrics:{handler_ms:performance.now()-handlerAt,boot_age_ms:handlerAt-bootAt}},500);
  }
});