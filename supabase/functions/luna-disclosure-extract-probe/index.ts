import { createClient } from "npm:@supabase/supabase-js@2";
import { unzipSync } from "npm:fflate@0.8.2";
import * as XLSX from "npm:xlsx@0.18.5";
const url=Deno.env.get("SUPABASE_URL")!;
const keys=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")??"{}");
const key=keys["default"]??Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const db=createClient(url,key);
const json=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:{"content-type":"application/json","cache-control":"no-store"}});
async function auth(req:Request){const token=req.headers.get("x-luna-scheduler");if(token){const r=await db.rpc("luna_validate_disclosure_scheduler_token",{p_token:token});if(!r.error&&r.data===true)return true;}const bearer=(req.headers.get("authorization")??"").replace(/^Bearer\s+/i,"");return !!key&&bearer===key;}
Deno.serve(async(req:Request)=>{if(req.method==="OPTIONS")return json({ok:true});if(!await auth(req))return json({ok:false,error:"unauthorized"},401);if(req.method!=="POST")return json({ok:false,error:"POST required"},405);
try{const body=await req.json().catch(()=>({}));const {data:doc,error}=await db.from("luna_disclosures").select("id,symbol,source_url,title").eq("extraction_status","PENDING").ilike("source_url","%.zip%").order("created_at",{ascending:true}).limit(1).maybeSingle();if(error)throw new Error(error.message);const target=body.url??doc?.source_url;if(!target)return json({ok:false,error:"NO_PENDING_ZIP"});const u=new URL(target);if(u.protocol!=="https:"||!/(^|\.)sec\.or\.th$/i.test(u.hostname))return json({ok:false,error:"URL_NOT_ALLOWED"},400);
const resp=await fetch(target,{headers:{"user-agent":"LUNA-Disclosure-Research/1.0","accept":"application/zip,application/octet-stream,*/*"},signal:AbortSignal.timeout(20000)});const bytes=new Uint8Array(await resp.arrayBuffer());if(!resp.ok)return json({ok:false,status:resp.status,bytes:bytes.length});if(body.mode==="download_check"){const signature=Array.from(bytes.slice(0,16)).map(x=>x.toString(16).padStart(2,"0")).join("");const isZip=bytes.length>=4&&bytes[0]===0x50&&bytes[1]===0x4b;const startText=new TextDecoder().decode(bytes.slice(0,Math.min(bytes.length,500))).replace(/[^\x20-\x7e\n\r\t]/g,".");return json({ok:resp.ok,status:resp.status,content_type:resp.headers.get("content-type"),bytes:bytes.length,signature_hex:signature,zip_signature:isZip,body_preview:startText});}if(body.mode==="sizes"&&bytes.length>8*1024*1024)return json({ok:true,bytes:bytes.length,zip_too_large:true});const files=unzipSync(bytes);const entries=Object.entries(files);const xentry=entries.find(([name])=>/financial.*statement.*\.xlsx$/i.test(name))??entries.find(([name])=>/\.xlsx$/i.test(name));if(!xentry)return json({ok:false,error:"NO_FINANCIAL_STATEMENTS_XLSX",entries:Object.keys(files)});if(body.mode==="sizes")return json({ok:true,doc:doc?{id:doc.id,symbol:doc.symbol}:null,bytes:bytes.length,entry_count:entries.length,xlsx_name:xentry[0],xlsx_bytes:xentry[1].length,entries:entries.map(([name,data])=>({name,bytes:data.length})).slice(0,80)});if(body.mode==="sheet_map"){
 const chosen=unzipSync(xentry[1],{filter(file){return file.name==="xl/workbook.xml"||file.name==="xl/_rels/workbook.xml.rels";}});
 const decoder=new TextDecoder();
 const workbookXml=decoder.decode(chosen["xl/workbook.xml"]??new Uint8Array());
 const relXml=decoder.decode(chosen["xl/_rels/workbook.xml.rels"]??new Uint8Array());
 const rels:Array<{id:string;target:string}>=[];
 for(const m of relXml.matchAll(/<Relationship\b([^>]*)\/?>/g)){
  const attrs=m[1];const id=attrs.match(/\bId="([^"]+)"/)?.[1];const target=attrs.match(/\bTarget="([^"]+)"/)?.[1];
  if(id&&target)rels.push({id,target});
 }
 const sheets:Array<{name:string;rid:string|null;target:string|null}>=[];
 for(const m of workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g)){
  const attrs=m[1];const name=attrs.match(/\bname="([^"]*)"/)?.[1]??"";const rid=attrs.match(/(?:r:id|id)="([^"]+)"/)?.[1]??null;
  const target=rels.find(r=>r.id===rid)?.target??null;
  sheets.push({name,rid,target});
 }
 return json({ok:true,doc:doc?{id:doc.id,symbol:doc.symbol}:null,xlsx_name:xentry[0],xlsx_bytes:xentry[1].length,sheets});
}
if(body.mode==="workbook_preview"){
 const chosen=unzipSync(xentry[1],{filter(file){return file.name==="xl/workbook.xml";}});
 const xml=new TextDecoder().decode(chosen["xl/workbook.xml"]??new Uint8Array());
 const tags:Array<{tag:string;count:number}>=[];
 for(const m of xml.matchAll(/<([A-Za-z_][\w:.-]*)\b/g)){
  const tag=m[1];const existing=tags.find(x=>x.tag===tag);if(existing)existing.count++;else tags.push({tag,count:1});
 }
 const definedNamesCount=[...xml.matchAll(/<definedName\b/g)].length;
 const customViewsCount=[...xml.matchAll(/<customWorkbookView\b/g)].length;
 const extCount=[...xml.matchAll(/<ext\b/g)].length;
 return json({ok:true,xlsx_name:xentry[0],xlsx_bytes:xentry[1].length,workbook_xml_bytes:chosen["xl/workbook.xml"]?.length??0,xml_prefix:xml.slice(0,3500),xml_suffix:xml.slice(-1200),definedNamesCount,customViewsCount,extCount,topTags:tags.sort((a,b)=>b.count-a.count).slice(0,25)});
}
if(body.mode==="inner_sizes"){const innerParts:Array<{name:string;originalSize:number}>=[];try{unzipSync(xentry[1],{filter(file){innerParts.push({name:file.name,originalSize:file.originalSize});return false;}});}catch(e){return json({ok:false,error:"INNER_ZIP_SCAN_FAILED:"+String(e).slice(0,200)},500);}return json({ok:true,doc:doc?{id:doc.id,symbol:doc.symbol}:null,bytes:bytes.length,xlsx_name:xentry[0],xlsx_bytes:xentry[1].length,inner_part_count:innerParts.length,largest_inner_parts:innerParts.sort((a,b)=>b.originalSize-a.originalSize).slice(0,80)});}
const wb=XLSX.read(xentry[1],{type:"array",cellDates:true});const sheets=wb.SheetNames.map(name=>{const ws=wb.Sheets[name];const rows=XLSX.utils.sheet_to_json(ws,{header:1,raw:false,defval:null}) as unknown[][];return {name,rows:rows.length,preview:rows.map((r,i)=>({i,row:r.slice(0,8)})).filter(x=>x.i<10||/revenue|profit|loss|total assets|total liabilities|equity holders/i.test(String(x.row[0]??"")))};});
return json({ok:true,doc:doc?{id:doc.id,symbol:doc.symbol}:null,bytes:bytes.length,entry_count:Object.keys(files).length,xlsx_name:xentry[0],sheets});
}catch(e){return json({ok:false,error:String(e)},500);}});
