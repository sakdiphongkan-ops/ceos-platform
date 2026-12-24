
import { createClient } from "npm:@supabase/supabase-js@2";

const SUPABASE_URL=Deno.env.get("SUPABASE_URL")!;
const SECRET_KEYS=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
const SERVICE_KEY=SECRET_KEYS.default ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const admin=createClient(SUPABASE_URL,SERVICE_KEY);

const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{
  status,
  headers:{
    "Content-Type":"application/json",
    "Cache-Control":"no-store, no-cache, must-revalidate, proxy-revalidate",
    "Access-Control-Allow-Origin":"https://luna-set-intraday-pilot-lw8ffz.v2.appdeploy.ai",
    "Access-Control-Allow-Methods":"GET,OPTIONS",
    "Access-Control-Allow-Headers":"authorization,apikey,content-type",
    "Vary":"Origin",
    "X-Content-Type-Options":"nosniff",
    "X-Frame-Options":"DENY",
    "Referrer-Policy":"no-referrer",
    "Permissions-Policy":"camera=(), microphone=(), geolocation=()"
  }
});

function decodeClaims(token:string){
  const part=token.split(".")[1];
  if(!part) return null;
  const normalized=part.replace(/-/g,"+").replace(/_/g,"/");
  const padded=normalized+"=".repeat((4-normalized.length%4)%4);
  const payload=atob(padded);
  return JSON.parse(payload);
}

async function authenticate(req:Request){
  const header=req.headers.get("Authorization");
  if(!header?.startsWith("Bearer ")) return {ok:false,status:401,reason:"AUTH_REQUIRED"};
  const token=header.slice("Bearer ".length).trim();
  if(!token) return {ok:false,status:401,reason:"AUTH_REQUIRED"};

  const {data,error}=await admin.auth.getUser(token);
  if(error || !data.user) return {ok:false,status:401,reason:"INVALID_USER_TOKEN"};

  let claims:any=null;
  try { claims=decodeClaims(token); } catch { return {ok:false,status:401,reason:"INVALID_JWT_PAYLOAD"}; }
  if(String(claims?.aal ?? "aal1")!=="aal2") return {ok:false,status:403,reason:"MFA_REQUIRED"};

  const rate=await admin.rpc("luna_security_rate_limit",{
    p_bucket_key:"customer:"+data.user.id+":me",
    p_limit:60,
    p_window_seconds:60
  });
  if(rate.error) return {ok:false,status:503,reason:"SECURITY_RATE_LIMIT_UNAVAILABLE"};
  if(rate.data?.allowed===false) return {ok:false,status:429,reason:"SECURITY_RATE_LIMITED"};

  const membership=await admin.from("luna_customer_memberships")
    .select("membership_id,customer_id,role,status,created_at,updated_at")
    .eq("user_id",data.user.id)
    .eq("status","ACTIVE")
    .limit(1)
    .maybeSingle();

  if(membership.error) return {ok:false,status:503,reason:"MEMBERSHIP_LOOKUP_FAILED"};
  if(!membership.data) return {ok:false,status:403,reason:"CUSTOMER_MEMBERSHIP_REQUIRED"};

  return {ok:true,user:data.user,membership:membership.data,claims};
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS") return json({ok:true});

  try{
    if(req.method!=="GET") return json({ok:false,error:{message:"METHOD_NOT_ALLOWED"}},405);
    const path=new URL(req.url).pathname;
    if(path.endsWith("/health")) return json({ok:true,status:"ACTIVE",auth:"JWT+MFA",tenant_boundary:"ACTIVE"});

    const caller=await authenticate(req);
    if(!caller.ok) return json({ok:false,error:{message:caller.reason}},caller.status);

    if(path.endsWith("/customer/v1/me") || path.endsWith("/me")){
      const customer=await admin.from("luna_customers")
        .select("id,external_customer_id,status,created_at,updated_at")
        .eq("id",caller.membership.customer_id)
        .maybeSingle();

      const subscriptions=await admin.from("luna_subscriptions")
        .select("plan_code,status,current_period_start,current_period_end,cancel_at_period_end,created_at,updated_at")
        .eq("customer_id",caller.membership.customer_id)
        .order("created_at",{ascending:false})
        .limit(10);

      const entitlements=await admin.from("luna_plan_entitlements")
        .select("plan_code,entitlement_code,limit_value,metadata")
        .in("plan_code",(subscriptions.data ?? []).map((x:any)=>x.plan_code).filter(Boolean));

      const errors=[customer.error,subscriptions.error,entitlements.error].filter(Boolean)
        .map((e:any)=>({message:e.message,code:e.code}));

      return json({
        ok:errors.length===0,
        user:{
          id:caller.user.id,
          email:caller.user.email ?? null,
          aal:String(caller.claims?.aal ?? "aal1")
        },
        membership:caller.membership,
        customer:customer.data ?? null,
        subscriptions:subscriptions.data ?? [],
        entitlements:entitlements.data ?? [],
        security:{
          mfa_required:true,
          customer_data_export_enabled:false
        },
        errors
      });
    }

    return json({ok:false,error:{message:"NOT_FOUND"}},404);
  }catch(error){
    console.error(error);
    return json({ok:false,error:{message:error instanceof Error?error.message:String(error)}},500);
  }
});
