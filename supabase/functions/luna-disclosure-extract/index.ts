import { createClient } from "npm:@supabase/supabase-js@2";
import { unzipSync, zipSync } from "npm:fflate@0.8.2";
import * as XLSX from "npm:xlsx@0.18.5";
const url=Deno.env.get("SUPABASE_URL")!;
const keys=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")??"{}");
const key=keys["default"]??Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")??"";
const db=createClient(url,key);
const json=(x:unknown,s=200)=>new Response(JSON.stringify(x),{status:s,headers:{"content-type":"application/json","cache-control":"no-store"}});
async function auth(req:Request){const token=req.headers.get("x-luna-scheduler");if(token){const r=await db.rpc("luna_validate_disclosure_scheduler_token",{p_token:token});if(!r.error&&r.data===true)return true;}const bearer=(req.headers.get("authorization")??"").replace(/^Bearer\s+/i,"");return !!key&&bearer===key;}
async function finishQueueTask(taskId:string,workerId:string,status:string,errorText:string|null,metadata:Record<string,unknown>={}){
 const {data,error}=await db.rpc("luna_finish_screening_task",{p_task_id:taskId,p_worker_id:workerId,p_status:status,p_error:errorText,p_metadata:metadata});
 return error?{ok:false,error:error.message}:{ok:true,status:data?.status??status};
}
async function sha(bytes:Uint8Array){const d=await crypto.subtle.digest("SHA-256",bytes);return [...new Uint8Array(d)].map(x=>x.toString(16).padStart(2,"0")).join("");}
function norm(v:unknown){return String(v??"").toLowerCase().replace(/[’']/g,"").replace(/[^a-z0-9]+/g," ").trim();}
function num(v:unknown):number|null{if(typeof v==="number"&&Number.isFinite(v))return v;if(v==null)return null;let s=String(v).trim();if(!s||s==="-"||s==="—")return null;let neg=/^\(.*\)$/.test(s);s=s.replace(/[(),\s]/g,"");if(!s||!/^[-+]?\d+(\.\d+)?$/.test(s))return null;const n=Number(s);return Number.isFinite(n)?(neg?-Math.abs(n):n):null;}
function rowText(r:unknown[]){return r.map(x=>String(x??"")).join(" ").trim();}
function unitLabel(s:{name:string;rows:unknown[][]}){
 const rows=s.rows;
 for(const r of rows.slice(0,40)){
  const t=rowText(r).replace(/[’‘]/g,"'");
  const m=t.match(/unit\s*[:\-]?\s*\(?\s*(million\s+baht|thousand\s+baht|baht)\b/i);
  if(m)return m[1].toLowerCase();
  if(/(?:baht|thb).{0,8}\b000\b/i.test(t)||/in thousands? of baht|thousands? of baht|bahts? in thousands?|thousand baht|baht thousand/i.test(t)||/\bthb\s*['\x60]?\s*000\b/i.test(t))return "thousand baht";
  if(/in millions? of baht|millions? of baht|million baht|baht million|\bthb\s*million/i.test(t))return "million baht";
  if(/(?:\bin\b|expressed in)\s*\(?\s*baht\b/i.test(t)||/\b(?:amounts?|currency)\s*[:\-]?\s*\(?\s*baht\b/i.test(t)||/^\s*\(?baht\)?\s*$/i.test(t))return "baht";
 }
 const head=norm(rows.slice(0,16).map(rowText).join(" "));
 const unitMatch=head.match(/\bunit\b.{0,80}\b(million|thousand)?\s*baht\b/i)
   ||head.match(/\b(?:in|expressed in)\s+(million|thousand)?\s*baht\b/i);
 if(unitMatch)return unitMatch[1]?unitMatch[1].toLowerCase()+" baht":"baht";
 const topRows=rows.slice(0,12).map(rowText).join(" ");
 const bahtTokens=(topRows.match(/\bbaht\b/gi)||[]).length;
 // Several adjacent "Baht" cells in the first statement header are per-column unit markers, not just an EPS note.
 if(bahtTokens>=2&&!/\b(?:thousand|million)\b/i.test(topRows))return "baht";
 return "unknown";
}

function currentConsolidatedCol(rows:unknown[][]){for(let i=0;i<Math.min(rows.length,12);i++){const r=rows[i]??[];for(let c=2;c<r.length;c++){if(/\b20\d{2}\b/.test(String(r[c]??"")))return c;}}return -1;}
function valueAt(r:unknown[],c:number){return num(r[c]);}
function labelText(row:unknown[],c:number){
 const parts:string[]=[];
 for(let i=0;i<Math.min(row.length,c);i++){
  const value=row[i];
  if(typeof value!=="string"||!value.trim())continue;
  const s=value.trim();
  if(num(s)!==null&&/^\(?[-+]?\d[\d,. ]*\)?$/.test(s))continue;
  if(/^(?:notes?|[a-z]?\d{1,3})$/i.test(s))continue;
  parts.push(s);
 }
 return parts.join(" ").replace(/\s+/g," ").trim()||String(row[0]??"").trim();
}
function findValue(rows:unknown[][],labels:RegExp[],c:number){
 for(let i=0;i<rows.length;i++){
  const label=norm(labelText(rows[i]??[],c));
  if(label&&labels.some(re=>re.test(label))){
   const v=valueAt(rows[i]??[],c);
   if(v!==null)return {value:v,row:i,label:labelText(rows[i]??[],c)};
  }
 }
 return null;
}
function extractSheet(rows:unknown[][],c:number,periodComparison:boolean){const out:Record<string,unknown>={};const specs:[string,RegExp[]][]=[
 ["revenue",[/^total revenues?$/,/^total income$/,/^total operating income$/,/^revenue from sales and services$/,/^revenue from sales$/,/^revenue from rendering services$/,/^revenue from rendering of services$/,/^revenue from contracts with customers$/,/^revenue from sale of goods$/,/^revenue from sales of goods$/,/^revenue from sales of electricity$/,/^revenue from sale of electricity$/,/^revenue from sales of electricity and steam$/,/^revenue from sale of electricity and steam$/,/^sales of electricity$/,/^sales of electricity.*$/,/^sale of electricity.*$/,/^revenue from .*electricity.*$/,/^sales and services income$/,/^sales and service income$/,/^sales income$/,/^revenues? from construction contracts?$/,/^revenues? from construction$/,/^sales and services revenue$/,/^service income$/,/^services income$/,/^sales revenue$/,/^operating revenue$/,/^revenue from operations$/]],
 ["sales_revenue",[/^revenue from sales$/]],
 ["gross_profit",[/^gross profit$/]],
 ["profit_before_tax",[/^profit before income tax$/,/^profit before tax$/]],
 ["net_profit_parent",[/^equity holders of the parent company$/]],
 ["net_profit_period",[/^profit loss for the period$/,/^profit for the period$/]],
 ["total_assets",[/^total assets$/]],
 ["cash_and_equivalents",[/^cash and cash equivalents$/]],
 ["total_current_assets",[/^total current assets$/]],
 ["total_current_liabilities",[/^total current liabilities$/]],
 ["total_liabilities",[/^total liabilities$/]],
 ["total_equity",[/^total shareholders equity$/,/^total equity$/]]
 ]; 
 for(const [key,labels] of specs){let found=findValue(rows,labels,c);if(key==="revenue"&&!found){const estate=findValue(rows,[/^revenue from sales of real estates?$/],c);const land=findValue(rows,[/^revenue from sales of land$/],c);if(estate&&land){out.revenue=estate.value+land.value;out.revenue_components={real_estate:estate.value,land:land.value,source_rows:[estate.row,land.row]};}}if(!found&&key==="net_profit_parent"){for(let i=0;i<rows.length;i++){if(/profit for the period attributable to/i.test(rowText(rows[i]??[]))){for(let j=i+1;j<Math.min(rows.length,i+4);j++){if(/equity holders of the parent company/i.test(norm(rows[j]?.[0]))){const v=valueAt(rows[j]??[],c);if(v!==null)found={value:v,row:j,label:String(rows[j]?.[0]??"")};break;}}break;}}}if(found)out[key]=found.value;}
 if(periodComparison){if(out.revenue_prior_year===undefined){const estate=findValue(rows,[/^revenue from sales of real estates?$/],c);const land=findValue(rows,[/^revenue from sales of land$/],c);if(estate&&land){const estatePrior=valueAt(rows[estate.row]??[],c+2);const landPrior=valueAt(rows[land.row]??[],c+2);if(estatePrior!==null&&landPrior!==null){out.revenue_prior_year=estatePrior+landPrior;out.revenue_prior_components={real_estate:estatePrior,land:landPrior,source_rows:[estate.row,land.row]};}}}for(let i=0;i<rows.length;i++){const label=norm(labelText(rows[i]??[],c));if([/^total revenues?$/,/^total income$/,/^total operating income$/,/^revenue from sales and services$/,/^revenue from sales$/,/^revenue from rendering services$/,/^revenue from rendering of services$/,/^revenue from contracts with customers$/,/^revenue from sale of goods$/,/^revenue from sales of goods$/,/^revenue from sales of electricity$/,/^revenue from sale of electricity$/,/^revenue from sales of electricity and steam$/,/^revenue from sale of electricity and steam$/,/^sales of electricity$/,/^sales of electricity.*$/,/^sale of electricity.*$/,/^revenue from .*electricity.*$/,/^sales and services income$/,/^sales and service income$/,/^sales income$/,/^revenues? from construction contracts?$/,/^sales and services revenue$/,/^service income$/,/^sales revenue$/,/^operating revenue$/,/^revenue from operations$/].some(re=>re.test(label))){const v=valueAt(rows[i]??[],c+2);if(v!==null)out.revenue_prior_year=v;break;}}for(let i=0;i<rows.length;i++){if(/equity holders of the parent company/i.test(norm(labelText(rows[i]??[],c)))){const v=valueAt(rows[i]??[],c+2);if(v!==null)out.net_profit_parent_prior_year=v;break;}}for(let i=0;i<rows.length;i++){if(/^profit loss for the period$|^profit for the period$/i.test(norm(labelText(rows[i]??[],c)))){const v=valueAt(rows[i]??[],c+2);if(v!==null)out.net_profit_period_prior_year=v;break;}}}
 for(let i=0;i<rows.length;i++){if(/profit \(baht per share\)/i.test(norm(labelText(rows[i]??[],c)))){const v=valueAt(rows[i]??[],c);if(v!==null){out.eps=v;break;}}}
 return out;
}
function parsePeriod(sheets:{name:string;rows:unknown[][]}[]){
 const headerText=(s:{name:string;rows:unknown[][]})=>s.name+" "+s.rows.slice(0,24).map(rowText).join(" ");
 const duration=(s:{name:string;rows:unknown[][]})=>{
  const name=norm(s.name);
  const head=norm(headerText(s));
  // Explicit worksheet names take precedence over incidental references elsewhere in the workbook.
  if(/\b3m\b|three month|three months|quarter|q[1-4]\b/.test(name))return 0;
  if(/\b6m\b|six month|six months|half year|first half|\bh1\b/.test(name))return 1;
  if(/\b9m\b|nine month|nine months/.test(name))return 2;
  if(/\bfy\b|12m\b|year ended|full year|twelve months/.test(name))return 3;
  if(/three month|three months|three month period|quarter/.test(head))return 0;
  if(/six month|six months|half year|first half|\bh1\b/.test(head))return 1;
  if(/nine month|nine months/.test(head))return 2;
  if(/year ended|full year|twelve months/.test(head))return 3;
  return 4;
 };
 const candidates=(s:{name:string;rows:unknown[][]})=>{
  const header=headerText(s);
  const found:Array<{date:string;year:number;raw:string;kind:number}>=[];
  const add=(year:number,month:number,day:number,raw:string)=>{
   if(year<1990||year>2035||month<1||month>12||day<1||day>31)return;
   const d=new Date(Date.UTC(year,month-1,day));
   if(d.getUTCFullYear()!==year||d.getUTCMonth()!==month-1||d.getUTCDate()!==day)return;
   found.push({date:d.toISOString().slice(0,10),year,raw,kind:duration(s)});
  };
  for(const m of header.matchAll(/\b(\d{1,2})\s+([A-Za-z]{3,12}),?\s+(20\d{2})\b/g)){
   const months=["january","february","march","april","may","june","july","august","september","october","november","december"];
   const ix=months.indexOf(m[2].toLowerCase());
   if(ix>=0)add(Number(m[3]),ix+1,Number(m[1]),m[0]);
  }
  for(const m of header.matchAll(/\b([A-Za-z]{3,12})\s+(\d{1,2}),?\s+(20\d{2})\b/g)){
   const months=["january","february","march","april","may","june","july","august","september","october","november","december"];
   const ix=months.indexOf(m[1].toLowerCase());
   if(ix>=0)add(Number(m[3]),ix+1,Number(m[2]),m[0]);
  }
  for(const m of header.matchAll(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g))add(Number(m[1]),Number(m[2]),Number(m[3]),m[0]);
  for(const m of header.matchAll(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})\b/g))add(Number(m[3]),Number(m[2]),Number(m[1]),m[0]);
  const unique=[...new Map(found.map(x=>[x.date,x])).values()];
  return unique.sort((a,b)=>b.date.localeCompare(a.date)).slice(0,12);
 };
 const statementOrder=[...sheets].sort((a,b)=>{
  const sa=duration(a),sb=duration(b);
  const statementScore=(s:{name:string;rows:unknown[][]})=>/pl\b|income|comprehensive|profit and loss/i.test(norm(headerText(s)))?0:10;
  return sa-sb||statementScore(a)-statementScore(b);
 });
 const preferred=statementOrder.find(s=>duration(s)===0)
   ??statementOrder.find(s=>duration(s)===1)
   ??statementOrder.find(s=>duration(s)===2)
   ??statementOrder.find(s=>duration(s)===3)
   ??statementOrder[0];
 let selected=preferred;
 let dateCandidates=selected?candidates(selected):[];
 // If the duration-labelled P&L tab splits the date unusually, use another official statement tab with an explicit reporting date.
 if(dateCandidates.length===0){
  const fallback=statementOrder.map(s=>({s,dates:candidates(s)})).find(x=>x.dates.length>0);
  if(fallback){selected=fallback.s;dateCandidates=fallback.dates;}
 }
 if(dateCandidates.length===0){
  return {period_end:null,report_year:null,report_period:"INTERIM",debug:{
   duration_source_sheet:preferred?.name??null,date_source_sheet:selected?.name??null,
   duration:preferred?duration(preferred):4,date_candidates:[],
   header_preview:selected?headerText(selected).slice(0,1200):null
  }};
 }
 const currentYear=dateCandidates.find(x=>x.year===new Date().getUTCFullYear());
 const chosen=currentYear??dateCandidates[0];
 const k=preferred?duration(preferred):duration(selected!);
 const reportPeriod=k===0?"Q":k===1?"H1":k===2?"9M":k===3?"FY":"INTERIM";
 return {period_end:chosen.date,report_year:chosen.year,report_period:reportPeriod,debug:{
  duration_source_sheet:preferred?.name??null,date_source_sheet:selected?.name??null,
  duration:k,chosen_date_raw:chosen.raw,date_candidates:dateCandidates,
  header_preview:selected?headerText(selected).slice(0,1200):null
 }};
}

async function processDoc(doc:any){const u=new URL(doc.source_url);if(u.protocol!=="https:"||!/(^|\.)sec\.or\.th$/i.test(u.hostname))throw new Error("URL_NOT_ALLOWED");const resp=await fetch(doc.source_url,{headers:{"user-agent":"LUNA-Disclosure-Research/1.0","accept":"application/zip,application/octet-stream,*/*"},signal:AbortSignal.timeout(20000)});if(!resp.ok)throw new Error("SEC_DOWNLOAD_HTTP_"+resp.status);const bytes=new Uint8Array(await resp.arrayBuffer());if(bytes.length<4)throw new Error("EMPTY_DOWNLOAD");if(bytes.length>8*1024*1024)throw new Error("ZIP_TOO_LARGE_FOR_EDGE_REVIEW");const oversizedWorkbooks:string[]=[];
 const files=unzipSync(bytes,{filter(file){
  if(!/\.(?:xlsx|xls)$/i.test(file.name))return false;
  if(file.originalSize>7*1024*1024){oversizedWorkbooks.push(file.name);return false;}
  return true;
 }});
 const entries=Object.entries(files);
 const oversizedFinancial=oversizedWorkbooks.find(name=>/financial.*statement.*\.(?:xlsx|xls)$/i.test(name));
 if(oversizedFinancial)throw new Error("WORKBOOK_TOO_LARGE_FOR_EDGE_REVIEW:"+oversizedFinancial);
 const xentry=
   entries.find(([name])=>/financial.*statement.*\.xlsx$/i.test(name))
   ??entries.find(([name])=>/\.xlsx$/i.test(name))
   ??entries.find(([name])=>/financial.*statement.*\.xls$/i.test(name))
   ??entries.find(([name])=>/\.xls$/i.test(name));
 if(!xentry){
  if(oversizedWorkbooks.length)throw new Error("WORKBOOK_TOO_LARGE_FOR_EDGE_REVIEW:"+oversizedWorkbooks[0]);
  throw new Error("NO_SUPPORTED_EXCEL_WORKBOOK_IN_ZIP");
 }
 if(xentry[1].length>7*1024*1024)throw new Error("WORKBOOK_TOO_LARGE_FOR_EDGE_REVIEW");
 const legacyXls=/\.xls$/i.test(xentry[0])&&!/\.xlsx$/i.test(xentry[0]);
 let workbookBytes=xentry[1];
 let degradedStyles=false;
 let oversizedStyles:{name:string;originalSize:number}|null=null;
 let oversizedWorkbookMetadata:{name:string;originalSize:number}|null=null;
 let workbookMetadataSanitized=false;
 let workbookMetadataRemovedDefinedNames=0;
 const auxiliarySheetsSkipped:Array<{name:string;path:string;originalSize:number}>=[];
 const skipWorksheetPaths=new Set<string>();
 if(!legacyXls){
  const innerParts:Array<{name:string;originalSize:number}>=[];
  try{
   unzipSync(xentry[1],{filter(file){innerParts.push({name:file.name,originalSize:file.originalSize});return false;}});
  }catch(e){throw new Error("XLSX_CONTAINER_INVALID:"+String(e).slice(0,180));}
  if(!innerParts.some(p=>p.name==="xl/workbook.xml"))throw new Error("XLSX_CONTAINER_MISSING_WORKBOOK");
  const xlParts=innerParts.filter(p=>p.name.startsWith("xl/"));
  const stylesPart=innerParts.find(p=>p.name==="xl/styles.xml");
  oversizedStyles=stylesPart&&stylesPart.originalSize>4*1024*1024?stylesPart:null;
  // Resolve worksheet names without inflating worksheet XML. Only a whitelisted auxiliary equity-history sheet may be stubbed.
  const mapParts=unzipSync(xentry[1],{filter(file){return file.name==="xl/workbook.xml"||file.name==="xl/_rels/workbook.xml.rels";}});
  const mapDecoder=new TextDecoder();
  const workbookXml=mapDecoder.decode(mapParts["xl/workbook.xml"]??new Uint8Array());
  const workbookMetadataPart=innerParts.find(p=>p.name==="xl/workbook.xml");
  if(workbookMetadataPart&&workbookMetadataPart.originalSize>4*1024*1024){
   if(workbookMetadataPart.originalSize>8*1024*1024)throw new Error("WORKBOOK_METADATA_TOO_LARGE_FOR_EDGE_REVIEW:"+workbookMetadataPart.originalSize);
   const definedNameCount=[...workbookXml.matchAll(/<definedName\b/g)].length;
   if(definedNameCount<10000)throw new Error("WORKBOOK_METADATA_TOO_LARGE_WITHOUT_EXCESS_DEFINED_NAMES:"+definedNameCount);
   oversizedWorkbookMetadata=workbookMetadataPart;
  }
  const relXml=mapDecoder.decode(mapParts["xl/_rels/workbook.xml.rels"]??new Uint8Array());
  const worksheetRels:Array<{id:string;target:string}>=[];
  for(const m of relXml.matchAll(/<Relationship\b([^>]*)\/?>/g)){
   const attrs=m[1];const id=attrs.match(/\bId="([^"]+)"/)?.[1];const target=attrs.match(/\bTarget="([^"]+)"/)?.[1];
   if(id&&target)worksheetRels.push({id,target});
  }
  const worksheetNameByPath=new Map<string,string>();
  for(const m of workbookXml.matchAll(/<sheet\b([^>]*)\/?>/g)){
   const attrs=m[1];const name=attrs.match(/\bname="([^"]*)"/)?.[1]??"";
   const rid=attrs.match(/(?:r:id|id)="([^"]+)"/)?.[1]??null;
   const target=worksheetRels.find(rel=>rel.id===rid)?.target;
   if(!target)continue;
   let path=target.replace(/\\/g,"/").replace(/^\/+/,"");
   if(!path.startsWith("xl/"))path="xl/"+path.replace(/^\.?\//,"");
   worksheetNameByPath.set(path,name);
  }
  const isAuxiliaryEquitySheet=(name:string)=>{
   const normalized=norm(name);
   return /^(?:ch conco|change conso(?:\s|$)|changes?(?: in)? (?:equity|shareholders)|statements? of changes(?:\s|$))/.test(normalized);
  };
  const oversizedWorksheets=innerParts.filter(part=>/^xl\/worksheets\/[^/]+\.xml$/i.test(part.name)&&part.originalSize>2*1024*1024);
  const unsupportedOversizedWorksheet=oversizedWorksheets.find(part=>!isAuxiliaryEquitySheet(worksheetNameByPath.get(part.name)??""));
  if(unsupportedOversizedWorksheet)throw new Error("WORKBOOK_XML_PART_TOO_LARGE_FOR_EDGE_REVIEW:"+unsupportedOversizedWorksheet.name+":"+unsupportedOversizedWorksheet.originalSize);
  const auxiliaryBytes=oversizedWorksheets.reduce((sum,part)=>sum+part.originalSize,0);
  if(oversizedWorksheets.length>1||auxiliaryBytes>110*1024*1024)throw new Error("AUXILIARY_WORKSHEETS_TOO_LARGE_FOR_EDGE_REVIEW:"+auxiliaryBytes);
  for(const part of oversizedWorksheets){
   skipWorksheetPaths.add(part.name);
   auxiliarySheetsSkipped.push({name:worksheetNameByPath.get(part.name)??part.name,path:part.name,originalSize:part.originalSize});
  }
  const drawingParts=innerParts.filter(p=>/^xl\/drawings\/.*\.xml$/i.test(p.name));
  const drawingBytes=drawingParts.reduce((sum,p)=>sum+p.originalSize,0);
  if(drawingBytes>12*1024*1024)throw new Error("WORKBOOK_DRAWINGS_TOO_LARGE_FOR_EDGE_REVIEW:"+drawingBytes);
  const nonStyleParts=innerParts.filter(p=>p.name!=="xl/styles.xml"&&!/^xl\/drawings\/.*\.xml$/i.test(p.name)&&!skipWorksheetPaths.has(p.name));
  const oversizedPart=nonStyleParts.find(p=>p.originalSize>(
   p.name==="xl/sharedStrings.xml"?3*1024*1024:
   /^xl\/worksheets\/[^/]+\.xml$/i.test(p.name)?2*1024*1024:
   p.name==="xl/workbook.xml"&&oversizedWorkbookMetadata?8*1024*1024:4*1024*1024
  ));
  if(oversizedPart)throw new Error("WORKBOOK_XML_PART_TOO_LARGE_FOR_EDGE_REVIEW:"+oversizedPart.name+":"+oversizedPart.originalSize);
  const nonStyleXlBytes=xlParts.filter(p=>p.name!=="xl/styles.xml"&&!/^xl\/drawings\/.*\.xml$/i.test(p.name)&&!skipWorksheetPaths.has(p.name)).reduce((sum,p)=>sum+p.originalSize,0);
  if(nonStyleXlBytes>16*1024*1024)throw new Error("WORKBOOK_XML_TOTAL_TOO_LARGE_FOR_EDGE_REVIEW:"+nonStyleXlBytes);
  if(oversizedStyles||auxiliarySheetsSkipped.length>0||oversizedWorkbookMetadata){
   const rejectedParts:Array<{name:string;originalSize:number}>=[];
   const unpacked=unzipSync(xentry[1],{filter(file){
    if(file.name==="xl/styles.xml"&&oversizedStyles)return false;
    if(skipWorksheetPaths.has(file.name))return false;
    const partLimit=/^xl\/drawings\/.*\.xml$/i.test(file.name)?12*1024*1024:
     file.name==="xl/sharedStrings.xml"?3*1024*1024:
     /^xl\/worksheets\/[^/]+\.xml$/i.test(file.name)?2*1024*1024:
     file.name==="xl/workbook.xml"&&oversizedWorkbookMetadata?8*1024*1024:
     file.name.startsWith("xl/")?4*1024*1024:4*1024*1024;
    if(file.originalSize>partLimit){rejectedParts.push({name:file.name,originalSize:file.originalSize});return false;}
    return true;
   }});
   if(rejectedParts.length){const part=rejectedParts[0];throw new Error("WORKBOOK_XML_PART_TOO_LARGE_FOR_EDGE_REVIEW:"+part.name+":"+part.originalSize);}
   if(!unpacked["xl/workbook.xml"]||!unpacked["xl/_rels/workbook.xml.rels"])throw new Error("XLSX_CONTAINER_MISSING_REQUIRED_PARTS");
   if(oversizedWorkbookMetadata){
    const sourceXml=new TextDecoder().decode(unpacked["xl/workbook.xml"]);
    const before=[...sourceXml.matchAll(/<definedName\b/g)].length;
    const sanitizedXml=sourceXml.replace(/<definedNames\b[^>]*>[\s\S]*?<\/definedNames>/i,"");
    const after=[...sanitizedXml.matchAll(/<definedName\b/g)].length;
    const removed=before-after;
    if(removed<10000||sanitizedXml.length>=sourceXml.length)throw new Error("WORKBOOK_DEFINED_NAMES_SANITIZATION_FAILED:"+removed);
    workbookMetadataRemovedDefinedNames=removed;
    workbookMetadataSanitized=true;
    unpacked["xl/workbook.xml"]=new TextEncoder().encode(sanitizedXml);
   }
   if(oversizedStyles){
    const minimalStylesXml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
    unpacked["xl/styles.xml"]=new TextEncoder().encode(minimalStylesXml);
    degradedStyles=true;
   }
   if(auxiliarySheetsSkipped.length){
    const emptySheetXml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData/></worksheet>';
    for(const sheet of auxiliarySheetsSkipped)unpacked[sheet.path]=new TextEncoder().encode(emptySheetXml);
   }
   workbookBytes=zipSync(unpacked,{level:1});
  }
 }
 const wb=XLSX.read(workbookBytes,{type:"array",cellDates:!degradedStyles,sheetRows:150,dense:true,cellStyles:false});
 const sheets=wb.SheetNames.map(name=>({name,rows:XLSX.utils.sheet_to_json(wb.Sheets[name],{header:1,raw:degradedStyles,defval:null}) as unknown[][]}));
 const metric:Record<string,unknown>={unit_financial:"as_reported",source_document_sha256:await sha(bytes),workbook_name:xentry[0],sheets:wb.SheetNames,auxiliary_sheets_skipped:auxiliarySheetsSkipped,workbook_metadata_sanitized:workbookMetadataSanitized,workbook_defined_names_removed:workbookMetadataRemovedDefinedNames,workbook_metadata_xml_original_bytes:oversizedWorkbookMetadata?.originalSize??null,style_fallback_applied:degradedStyles,style_xml_original_bytes:oversizedStyles?.originalSize??null};

 metric.unit_by_sheet=Object.fromEntries(sheets.map(s=>[s.name,unitLabel(s)]));
 
 if(degradedStyles&&(Object.values(metric.unit_by_sheet as Record<string,string>).some(v=>v==="unknown"))){
  metric.unit_label_debug=Object.fromEntries(sheets.filter(s=>(metric.unit_by_sheet as Record<string,string>)[s.name]==="unknown").map(s=>[s.name,s.rows.slice(0,20).map((row,i)=>({row,text:rowText(row)})).filter(x=>x.row<8||/unit|baht|thb|thousand|million|currency|amount/i.test(x.text)).slice(0,16)]));
 }
 const findSheet=(re:RegExp)=>sheets.find(s=>re.test(norm(s.name+" "+s.rows.slice(0,16).map(rowText).join(" "))));
 const sheetText=(s:{name:string;rows:unknown[][]})=>s.name+" "+s.rows.slice(0,16).map(rowText).join(" ");
 const incomeSheets=sheets.filter(s=>/\bpl\b|income|comprehensive|profit and loss/i.test(norm(s.name+" "+s.rows.slice(0,16).map(rowText).join(" ")))||((/\b3m\b|3 month|quarter/i.test(norm(s.name)))&&s.rows.slice(0,8).some(r=>/comprehensive income|income statement|profit and loss/i.test(rowText(r)))));
 const scoreIncome=(s:{name:string;rows:unknown[][]})=>(/\bthb\b/i.test(s.name)?0:1);const pl=incomeSheets.filter(s=>/three.month|three months|three-month|quarter|[1-4]q|q[1-4]/i.test(sheetText(s))).sort((a,b)=>scoreIncome(a)-scoreIncome(b))[0]??findSheet(/^p l 3 month|^pl 3 month|income.*3 month|profit.*3 month|comprehensive income.*(?:2q|q2|quarter|three)/);const plCont=findSheet(/^p l 3 month.*conti|^pl 3 month.*conti|income.*3 month.*conti|comprehensive.*inc.*3m/);const ytd=incomeSheets.filter(s=>/six.month|six months|six-month|half.year|first half|\bh1\b/i.test(sheetText(s))).sort((a,b)=>scoreIncome(a)-scoreIncome(b))[0]??findSheet(/^p l 6 month|^pl 6 month|income.*6 month|profit.*6 month|comprehensive income.*six/);const ytdCont=findSheet(/^p l 6 month.*conti|^pl 6 month.*conti|income.*6 month.*conti|comprehensive.*inc.*6m/);const asset=findSheet(/financial position|^bs|^asset|balance sheet/i);const liability=findSheet(/^liabilities$|liabilities 1/i);const liability2=findSheet(/liabilities 2/);
 if(pl){const c=currentConsolidatedCol(pl.rows);if(c>=0){metric.quarter=extractSheet(pl.rows,c,true);metric.quarter_sheet=pl.name;if((metric.quarter as Record<string,unknown>).revenue===undefined){metric.revenue_debug_rows=pl.rows.map((row,i)=>({row:i,label:row.slice(0,c).map(v=>String(v??"").trim()).filter(Boolean).filter(v=>num(v)===null).join(" "),cells:row.slice(0,Math.min(row.length,c+4)).map(v=>v??null)})).filter(x=>/revenue|electricity|sales|energy|steam|power|income|turnover|generation/i.test(x.label)||/revenue|electricity|sales|energy|steam|power|income|turnover|generation/i.test(x.cells.map(v=>String(v??"")).join(" "))).slice(0,40);}}}
 if(plCont){const c=currentConsolidatedCol(plCont.rows);if(c>=0){const m=extractSheet(plCont.rows,c,true);metric.quarter={...(metric.quarter as object??{}),...m};metric.quarter_continuation=plCont.name;}}
 if(ytd){const c=currentConsolidatedCol(ytd.rows);if(c>=0){metric.ytd=extractSheet(ytd.rows,c,true);metric.ytd_sheet=ytd.name;}}
 if(ytdCont){const c=currentConsolidatedCol(ytdCont.rows);if(c>=0){const m=extractSheet(ytdCont.rows,c,true);metric.ytd={...(metric.ytd as object??{}),...m};metric.ytd_continuation=ytdCont.name;}}
 if(asset){const c=currentConsolidatedCol(asset.rows);if(c>=0){metric.balance=extractSheet(asset.rows,c,false);metric.balance_sheet=asset.name;}}
 if(liability){const c=currentConsolidatedCol(liability.rows);if(c>=0){const m=extractSheet(liability.rows,c,false);metric.balance={...(metric.balance as object??{}),...m};metric.liability_sheet=liability.name;}}
 if(liability2){const c=currentConsolidatedCol(liability2.rows);if(c>=0){const m=extractSheet(liability2.rows,c,false);metric.balance={...(metric.balance as object??{}),...m};metric.liability_continuation=liability2.name;}}
 const balanceSources:Record<string,string>={};
 const balanceUnitMap=metric.unit_by_sheet as Record<string,string>;
 const primaryBalanceSheet=String(metric.balance_sheet??"");
 const primaryBalanceUnit=balanceUnitMap[primaryBalanceSheet];
 const primaryBalanceColumn=asset?currentConsolidatedCol(asset.rows):-1;
 const balanceRecord=(metric.balance??{}) as Record<string,unknown>;
 if(primaryBalanceSheet){for(const field of Object.keys(balanceRecord))balanceSources[field]=primaryBalanceSheet;}
 const balanceSheetCandidates=sheets.filter(s=>{
  if(s.name===primaryBalanceSheet)return false;
  const header=norm(s.name+" "+s.rows.slice(0,16).map(rowText).join(" "));
  if(!(/(^bs(?:\s*\d+)?\b|balance sheet|financial position|liabilities)/i.test(header)))return false;
  if(/separate financial|company only/i.test(header)&&!/consolidated financial (?:information|statements)|consolidated statement/i.test(header))return false;
  return true;
 });
 for(const candidate of balanceSheetCandidates){
  const candidateUnit=balanceUnitMap[candidate.name];
  if(!primaryBalanceUnit||candidateUnit!==primaryBalanceUnit||candidateUnit==="unknown")continue;
  let column=currentConsolidatedCol(candidate.rows);
  if(column<0)column=primaryBalanceColumn;
  if(column<0)continue;
  const extra=extractSheet(candidate.rows,column,false) as Record<string,unknown>;
  for(const field of ["total_assets","total_liabilities","total_current_assets","total_current_liabilities","cash_and_equivalents","total_equity"]){
   if((balanceRecord[field]===undefined||balanceRecord[field]===null)&&extra[field]!==undefined&&extra[field]!==null){
    balanceRecord[field]=extra[field];
    balanceSources[field]=candidate.name;
   }
  }
 }
 metric.balance=balanceRecord;
 metric.balance_metric_sources=balanceSources;
 if(balanceRecord.total_liabilities===undefined){
  metric.balance_debug_rows=balanceSheetCandidates.map(s=>{
   let column=currentConsolidatedCol(s.rows);
   if(column<0)column=primaryBalanceColumn;
   return {sheet:s.name,unit:balanceUnitMap[s.name]??"unknown",column,
    rows:s.rows.map((row,i)=>({row:i,label:labelText(row,column),cells:row.slice(0,Math.max(1,Math.min(row.length,(column<0?5:column+4)))).map(v=>v??null)}))
      .filter(x=>/liabilit|total assets|shareholders equity|total equity|financial position|balance sheet/i.test(String(x.label))).slice(0,30)};
  }).slice(0,8);
 }
 const q=metric.quarter as Record<string,number>|undefined;const b=metric.balance as Record<string,number>|undefined;
 const pNow=q?.net_profit_parent??q?.net_profit_consolidated??q?.net_profit_period;
 const pPrior=q?.net_profit_parent_prior_year??q?.net_profit_consolidated_prior_year??q?.net_profit_period_prior_year;
 const period=parsePeriod(sheets);metric.period_parse_debug=period.debug;
 const consolidatedEvidence=sheets.some(s=>/consolidated f\/s|consolidated fs|consolidated financial statements|consolidated statement of financial position|consolidated statements of comprehensive income|consolidated financial information/i.test(s.rows.slice(0,16).map(rowText).join(" ")));
 const separateEvidence=sheets.some(s=>/separate financial statements|company only financial statements|separate financial information/i.test(s.rows.slice(0,16).map(rowText).join(" ")));
 const consolidation=consolidatedEvidence?true:separateEvidence?false:null;const sectorResult=await db.from("luna_universe").select("sector,industry").eq("symbol",doc.symbol).maybeSingle();if(sectorResult.error)throw new Error("SECTOR_LOOKUP_FAILED:"+sectorResult.error.message);const sector=String(sectorResult.data?.sector??"");const industry=String(sectorResult.data?.industry??"");const sectorKnown=Boolean(sector||industry);const financialSector=/financial|bank|insurance|securities|capital market|credit|leasing/i.test(sector+" "+industry);const applyGenericBalanceRules=!financialSector;metric.sector=sector||null;metric.industry=industry||null;
 const derived:Record<string,number>={};
 if(q?.revenue!==undefined&&q.revenue_prior_year!==undefined&&q.revenue_prior_year!==0)derived.quarter_revenue_yoy_pct=(q.revenue/q.revenue_prior_year-1)*100;
 if(pNow!==undefined&&pPrior!==undefined&&pPrior!==0)derived.quarter_profit_yoy_pct=(pNow/pPrior-1)*100;
 if(q?.gross_profit!==undefined&&q.revenue!==undefined&&q.revenue!==0)derived.quarter_gross_margin_pct=q.gross_profit/q.revenue*100;
 if(pNow!==undefined&&q?.revenue!==undefined&&q.revenue!==0)derived.quarter_parent_net_margin_pct=pNow/q.revenue*100;
 if(b?.total_current_assets!==undefined&&b.total_current_liabilities!==undefined&&b.total_current_liabilities!==0)derived.current_ratio=b.total_current_assets/b.total_current_liabilities;
 if(b?.total_liabilities!==undefined&&b.total_equity!==undefined&&b.total_equity!==0)derived.liabilities_to_equity=b.total_liabilities/b.total_equity;
 if(b?.cash_and_equivalents!==undefined&&b.total_current_liabilities!==undefined&&b.total_current_liabilities!==0)derived.cash_to_current_liabilities=b.cash_and_equivalents/b.total_current_liabilities;
 metric.derived=derived;
 const flags:string[]=[];if(auxiliarySheetsSkipped.length)flags.push("AUXILIARY_EQUITY_SHEET_SKIPPED_REVIEW_REQUIRED");if(workbookMetadataSanitized)flags.push("WORKBOOK_DEFINED_NAMES_STRIPPED_REVIEW_REQUIRED");if(pNow!==undefined&&pNow<0)flags.push("QUARTERLY_NET_LOSS");if(q?.revenue!==undefined&&q.revenue_prior_year!==undefined&&q.revenue_prior_year>0&&q.revenue<q.revenue_prior_year)flags.push("QUARTERLY_REVENUE_DOWN_YOY");if(pNow!==undefined&&pPrior!==undefined&&pPrior>0&&pNow<pPrior)flags.push("QUARTERLY_PROFIT_DOWN_YOY");if(applyGenericBalanceRules){if(b?.total_current_assets!==undefined&&b.total_current_liabilities!==undefined&&b.total_current_liabilities>0&&b.total_current_assets/b.total_current_liabilities<1)flags.push("CURRENT_RATIO_BELOW_1");if(b?.total_liabilities!==undefined&&b.total_equity!==undefined&&b.total_equity>0&&b.total_liabilities/b.total_equity>2)flags.push("HIGH_LIABILITIES_TO_EQUITY");if(b?.cash_and_equivalents!==undefined&&b.total_current_liabilities!==undefined&&b.total_current_liabilities>0&&b.cash_and_equivalents<b.total_current_liabilities)flags.push("CASH_BELOW_CURRENT_LIABILITIES_REVIEW");}
 if(degradedStyles)flags.push("STYLE_SHEET_FALLBACK_REVIEW_REQUIRED");const missing:string[]=[];if(q?.revenue===undefined)missing.push("quarter.revenue");if(pNow===undefined)missing.push("quarter.net_profit_parent_or_consolidated_or_period");if(b?.total_assets===undefined)missing.push("balance.total_assets");if(b?.total_liabilities===undefined)missing.push("balance.total_liabilities");if(consolidation===null)missing.push("consolidation_basis");if(!period.period_end)missing.push("period_end");if(period.report_period!=="Q")missing.push("quarter_period");if(!sectorKnown)missing.push("sector_or_industry");if(financialSector)missing.push("sector_specific_financial_ratios");const unitMap=metric.unit_by_sheet as Record<string,string>;
 const criticalUnitSheetNames=[metric.quarter_sheet,metric.quarter_continuation,metric.balance_sheet,metric.liability_sheet,metric.liability_continuation].filter((v):v is string=>typeof v==="string"&&v.trim().length>0);
 const criticalUnitEvidencePresent=typeof metric.quarter_sheet==="string"&&typeof metric.balance_sheet==="string"&&criticalUnitSheetNames.length>=2&&criticalUnitSheetNames.every(name=>typeof unitMap[name]==="string"&&unitMap[name].trim().length>0&&unitMap[name].toLowerCase()!=="unknown");
 if(!criticalUnitEvidencePresent)missing.push("financial_unit_unknown");if(degradedStyles)missing.push("style_sheet_fallback_requires_manual_audit");if(auxiliarySheetsSkipped.length)missing.push("auxiliary_equity_sheet_skipped_requires_audit");if(workbookMetadataSanitized)missing.push("workbook_defined_names_stripped_requires_manual_audit");const count=[q?.revenue,pNow,b?.total_assets,b?.total_liabilities].filter(x=>x!==undefined).length;const confidence=degradedStyles?Math.min(0.45,count>=2?0.45:0.25):(auxiliarySheetsSkipped.length||workbookMetadataSanitized)?Math.min(0.65,count>=2?0.65:0.25):count>=4&&consolidation!==null&&period.period_end&&period.report_period==="Q"?0.85:count>=2?0.65:0.25;
 const extractedStatus=!degradedStyles&&!auxiliarySheetsSkipped.length&&!workbookMetadataSanitized&&count>=4&&pNow!==undefined&&period.period_end&&period.report_period==="Q"?"EXTRACTED":"REVIEW_REQUIRED";
 const rawMeta={...(doc.raw_metadata??{}),extraction:{engine:"luna-xlsx-financial-parser-v33",extracted_at:new Date().toISOString(),download_bytes:bytes.length,document_sha256:metric.source_document_sha256,workbook_name:xentry[0],sheet_names:wb.SheetNames,period,metrics_found:count,missing_fields:missing,flags,unit:"financial values as reported in workbook; unit_by_sheet records source units; no implicit scaling",consolidated_basis:consolidation,method:degradedStyles?"style XML exceeded safe size; original styles replaced with minimal styles and raw cell values used; all results remain REVIEW_REQUIRED for independent audit":"label-and-period-column extraction; source units retained; consolidation must be explicit; generic balance-sheet flags are suppressed for known financial sectors; unknown sector classification remains review-required"}};
 const {error:upErr}=await db.from("luna_disclosures").update({source_hash:metric.source_document_sha256,extraction_status:extractedStatus,extracted_at:new Date().toISOString(),report_year:period.report_year,report_period:period.report_period,period_end:period.period_end,consolidated:consolidation,raw_metadata:rawMeta,updated_at:new Date().toISOString()}).eq("id",doc.id);if(upErr)throw new Error("DISCLOSURE_UPDATE_FAILED:"+upErr.message);
 const screenPayload={symbol:doc.symbol,disclosure_id:doc.id,asof_date:period.period_end??new Date().toISOString().slice(0,10),screening_version:"luna-financial-first-pass-v33",status:"REVIEW_REQUIRED",metrics:metric,flags:{flags,rule_based:true,not_trade_signal:true},missing_fields:missing,source_urls:[doc.source_url],confidence,rationale:"Automated extraction from official SEC financial statement workbook. If period_end is missing, asof_date is the processing date only and must not be treated as financial period. Candidate flags are preliminary; unit/period/consolidation mapping and audited status require validation before any investment decision."};
 const priorScreen=await db.from("luna_disclosure_screenings").select("id").eq("disclosure_id",doc.id).eq("screening_version","luna-financial-first-pass-v33").limit(1).maybeSingle();let screen:any=null;let screenErr:any=null;
 if(priorScreen.data?.id){const upd=await db.from("luna_disclosure_screenings").update(screenPayload).eq("id",priorScreen.data.id).select("id").single();screen=upd.data;screenErr=upd.error;}else{const ins=await db.from("luna_disclosure_screenings").insert(screenPayload).select("id").single();screen=ins.data;screenErr=ins.error;}
 if(screenErr)throw new Error("SCREENING_UPSERT_FAILED:"+screenErr.message);const stateUpdate=await db.from("luna_disclosure_symbol_state").update({latest_disclosure_id:doc.id,latest_screening_id:screen.id,status:"REVIEW_REQUIRED",updated_at:new Date().toISOString()}).eq("symbol",doc.symbol);if(stateUpdate.error)throw new Error("SYMBOL_STATE_UPDATE_FAILED:"+stateUpdate.error.message);
 return {symbol:doc.symbol,disclosure_id:doc.id,screening_id:screen.id,status:extractedStatus,metrics_found:count,missing_fields:missing,flags,period,workbook:xentry[0],sheet_names:wb.SheetNames,confidence};
}
Deno.serve(async(req:Request)=>{if(req.method==="OPTIONS")return json({ok:true});if(!await auth(req))return json({ok:false,error:"unauthorized"},401);if(req.method!=="POST")return json({ok:false,error:"POST required"},405);let runId:string|null=null;
 try{const body=await req.json().catch(()=>({}));const limit=Math.min(2,Math.max(1,Number(body.limit??2)));const {data:run,error:runCreateError}=await db.from("luna_disclosure_runs").insert({status:"RUNNING",source:"SEC_XLSX_EXTRACTOR",source_status:"PENDING",symbols_seen:0,filings_seen:0,filings_new:0,records_screened:0,metadata:{limit,parser:"luna-xlsx-financial-parser-v33",selection:"latest_financial_filing_per_symbol"}}).select("id").single();if(runCreateError)throw new Error("EXTRACT_RUN_CREATE_FAILED:"+runCreateError.message);runId=run.id;const staleCutoff=new Date(Date.now()-120000).toISOString();const staleRuns=await db.from("luna_disclosure_runs").update({finished_at:new Date().toISOString(),status:"FAILED",source_status:"ERROR",error_code:"STALE_EXTRACTOR_RUN",error_detail:"Prior extractor run exceeded 120 seconds without a final status; marked failed by the next scheduled invocation."}).eq("source","SEC_XLSX_EXTRACTOR").eq("status","RUNNING").lt("started_at",staleCutoff).neq("id",run.id);if(staleRuns.error)throw new Error("STALE_RUN_CLEANUP_FAILED:"+staleRuns.error.message);const requestedSymbol=String(body.symbol??"").trim().toUpperCase();const workerId="sec-financial-extractor-v1";let claimedTasks:any[]=[];if(!requestedSymbol){const {data:claimed,error:claimError}=await db.rpc("luna_claim_screening_tasks_by_type",{p_worker_id:workerId,p_task_type:"FINANCIAL_EXTRACTION",p_limit:limit});if(claimError)throw new Error("EXTRACTION_QUEUE_CLAIM_FAILED:"+claimError.message);claimedTasks=(claimed??[]) as any[];}const claimedSymbols=new Set(claimedTasks.map((t:any)=>String(t.symbol).toUpperCase()));const queueTaskBySymbol=new Map(claimedTasks.map((t:any)=>[String(t.symbol).toUpperCase(),t]));const {data:allDocs,error}=await db.from("luna_disclosures").select("id,symbol,source_url,created_at,extraction_status").ilike("source_url","%.zip%").order("created_at",{ascending:false}).limit(1000);if(error)throw new Error("PENDING_READ_FAILED:"+error.message);const filingDate=(u:string)=>{const m=u.match(/FIN(\d{2})(\d{2})(20\d{2})(\d{6})?/i);if(!m)return 0;return Date.UTC(Number(m[3]),Number(m[2])-1,Number(m[1]),Number((m[4]??"000000").slice(0,2)),Number((m[4]??"000000").slice(2,4)),Number((m[4]??"000000").slice(4,6)));};const latestBySymbol=new Map<string,any>();for(const d of allDocs??[]){if(!d.symbol||! /FIN\d{8}/i.test(d.source_url))continue;const prev=latestBySymbol.get(d.symbol);const dt=filingDate(d.source_url);const pt=prev?filingDate(prev.source_url):0;if(!prev||dt>pt||(dt===pt&&Date.parse(d.created_at)>Date.parse(prev.created_at)))latestBySymbol.set(d.symbol,d);}const selectedDocs=[...latestBySymbol.values()].filter(d=>d.extraction_status==="PENDING"&&(!requestedSymbol?claimedSymbols.has(String(d.symbol).toUpperCase()):String(d.symbol).toUpperCase()===requestedSymbol)).sort((a,b)=>filingDate(b.source_url)-filingDate(a.source_url)||Date.parse(b.created_at)-Date.parse(a.created_at)).slice(0,limit);const {data:details,error:detailError}=await db.from("luna_disclosures").select("id,symbol,source_url,title,raw_metadata,created_at").in("id",selectedDocs.map(d=>d.id));if(detailError)throw new Error("PENDING_DETAIL_READ_FAILED:"+detailError.message);const detailMap=new Map((details??[]).map((d:any)=>[d.id,d]));const docs=selectedDocs.map(d=>detailMap.get(d.id)).filter(Boolean);const results:any[]=[];const queue=(docs??[]) as any[];for(let i=0;i<queue.length;i+=1){const batch=queue.slice(i,i+1);const done=await Promise.all(batch.map(async(doc:any)=>{try{const attempt=Number(doc.raw_metadata?.extraction_attempt_count??0)+1;const attemptedAt=new Date().toISOString();const parserUpgrade=doc.raw_metadata?.parser_upgrade_retry;const forcedParserUpgrade=(parserUpgrade?.version==="luna-xlsx-financial-parser-v16"||parserUpgrade?.version==="luna-xlsx-financial-parser-v17"||parserUpgrade?.version==="luna-xlsx-financial-parser-v18"||parserUpgrade?.version==="luna-xlsx-financial-parser-v19"||parserUpgrade?.version==="luna-xlsx-financial-parser-v20"||parserUpgrade?.version==="luna-xlsx-financial-parser-v21"||parserUpgrade?.version==="luna-xlsx-financial-parser-v22"||parserUpgrade?.version==="luna-xlsx-financial-parser-v23"||parserUpgrade?.version==="luna-xlsx-financial-parser-v24"||parserUpgrade?.version==="luna-xlsx-financial-parser-v25"||parserUpgrade?.version==="luna-xlsx-financial-parser-v30"||parserUpgrade?.version==="luna-xlsx-financial-parser-v31"||parserUpgrade?.version==="luna-xlsx-financial-parser-v32"||parserUpgrade?.version==="luna-xlsx-financial-parser-v33")&&parserUpgrade?.consumed!==true;if(attempt>=3&&!forcedParserUpgrade){const quarantine=await db.from("luna_disclosures").update({extraction_status:"REVIEW_REQUIRED",raw_metadata:{...(doc.raw_metadata??{}),extraction_attempt_count:attempt,last_extraction_attempt_at:attemptedAt,extraction_error:"REPEATED_WORKER_RESOURCE_LIMIT_REVIEW"},updated_at:attemptedAt}).eq("id",doc.id);if(quarantine.error)throw new Error("REPEAT_FAILURE_QUARANTINE_FAILED:"+quarantine.error.message);return {symbol:doc.symbol,disclosure_id:doc.id,status:"REVIEW_REQUIRED",error:"REPEATED_WORKER_RESOURCE_LIMIT_REVIEW"};}const attemptMetadata={...(doc.raw_metadata??{}),extraction_attempt_count:attempt,last_extraction_attempt_at:attemptedAt};if(forcedParserUpgrade)attemptMetadata.parser_upgrade_retry={...parserUpgrade,consumed:true,attempted_at:attemptedAt,attempt};const attemptUpdate=await db.from("luna_disclosures").update({raw_metadata:attemptMetadata,updated_at:attemptedAt}).eq("id",doc.id);if(attemptUpdate.error)throw new Error("ATTEMPT_TRACKING_FAILED:"+attemptUpdate.error.message);doc.raw_metadata=attemptMetadata;return await processDoc(doc);}catch(e){const msg=String(e);await db.from("luna_disclosures").update({extraction_status:"REVIEW_REQUIRED",raw_metadata:{...(doc.raw_metadata??{}),extraction_error:msg.slice(0,800),extraction_attempted_at:new Date().toISOString()},updated_at:new Date().toISOString()}).eq("id",doc.id);return {symbol:doc.symbol,disclosure_id:doc.id,status:"REVIEW_REQUIRED",error:msg.slice(0,300)};}}));results.push(...done);}
 if(!requestedSymbol){
  for(const task of claimedTasks){
   const result=results.find((x:any)=>String(x.symbol).toUpperCase()===String(task.symbol).toUpperCase());
   const queueStatus=!result?"COMPLETED":(!result.error&&result.status==="EXTRACTED"?"COMPLETED":"REVIEW_REQUIRED");
   const queueResult=await finishQueueTask(task.id,workerId,queueStatus,result?.error?String(result.error).slice(0,1500):null,{disclosure_id:result?.disclosure_id??task.metadata?.disclosure_id??null,screening_id:result?.screening_id??null,extraction_status:result?.status??"NO_PENDING_LATEST_DOCUMENT",finished_at:new Date().toISOString()});
   if(!queueResult.ok)results.push({symbol:task.symbol,status:"QUEUE_FINISH_ERROR",error:queueResult.error});
  }
 }
 const failed=results.filter(x=>x.error).length;const finishedAt=new Date().toISOString();if(runId){const runUpdate=await db.from("luna_disclosure_runs").update({finished_at:finishedAt,status:failed?"PARTIAL":"COMPLETED",source_status:results.length?"REACHABLE":"NO_PENDING_LATEST_FILINGS",symbols_seen:results.length,filings_seen:docs.length,filings_new:results.length,records_screened:results.filter(x=>x.screening_id).length,error_code:failed?"EXTRACTION_REVIEW_REQUIRED":null,error_detail:failed?results.filter(x=>x.error).map(x=>x.symbol+":"+x.error).join("; ").slice(0,2000):null,metadata:{limit,parser:"luna-xlsx-financial-parser-v33",selection:"latest_financial_filing_per_symbol",trade_signals_created:0,orders_created:0}}).eq("id",runId);if(runUpdate.error)throw new Error("EXTRACT_RUN_UPDATE_FAILED:"+runUpdate.error.message);}return json({ok:true,run_id:runId,processed:results.length,results,limits:{max_per_run:2,concurrency:1,trade_signals_created:0,orders_created:0}});
 }catch(e){const msg=String(e);if(runId)await db.from("luna_disclosure_runs").update({finished_at:new Date().toISOString(),status:"FAILED",source_status:"ERROR",error_code:"EXTRACTOR_WORKER_ERROR",error_detail:msg.slice(0,2000)}).eq("id",runId);return json({ok:false,error:msg},500);}
});