import { createClient } from "npm:@supabase/supabase-js@2.58.0";
const PROJECT_URL=Deno.env.get("SUPABASE_URL")||"";
const EXPECTED="https://dolgltddpnxzwlqigtjw.supabase.co";
const ORIGIN="https://www.jakgastudio.com";
const secretKey=()=>{try{const k=JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS")||"{}");if(k.default)return k.default}catch{}return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")||""};
const SENDER=(Deno.env.get("SOLAPI_SENDER")||"").replace(/\D/g,"");
const API_KEY=Deno.env.get("SOLAPI_API_KEY")||"";
const API_SECRET=Deno.env.get("SOLAPI_API_SECRET")||"";
const READY=!!(API_KEY&&API_SECRET&&/^0\d{8,10}$/.test(SENDER));
// Fail closed until the separately approved production SMS verification.
const SCOPE=Deno.env.get("PARTICIPANT_SMS_LIVE_SCOPE")||"off";
const ALLOW=new Set((Deno.env.get("PARTICIPANT_SMS_LIVE_ALLOWLIST")||"").split(",").map(x=>x.replace(/\D/g,"")).filter(x=>/^01[016789]\d{7,8}$/.test(x)));
const LIVE=READY&&(SCOPE==="all"||SCOPE==="approved"&&ALLOW.size>0);
const liveEligible=groups=>LIVE&&groups.length>0&&groups.length<=200&&(SCOPE==="all"||groups.length<=20&&groups.every(g=>ALLOW.has(g.phone)));
const uuid=v=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const hex=b=>Array.from(new Uint8Array(b)).map(x=>x.toString(16).padStart(2,"0")).join("");
const response=(payload,status=200)=>new Response(JSON.stringify(payload),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","Access-Control-Allow-Origin":ORIGIN,"Vary":"Origin"}});
const fail=(message,status=400)=>{throw Object.assign(new Error(message),{status})};
const hash=async s=>hex(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s)));
async function proof(s){
 const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(secretKey()),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 return hex(await crypto.subtle.sign("HMAC",k,new TextEncoder().encode("participant-sms-v1:"+s)));
}
function safeEq(a,b){if(typeof a!=="string"||typeof b!=="string"||a.length!==b.length)return false;let d=0;for(let i=0;i<a.length;i++)d|=a.charCodeAt(i)^b.charCodeAt(i);return d===0;}
function koreanPhone(v){let p=String(v||"").replace(/\D/g,"");if(/^82(?:10|1[16789])\d{7,8}$/.test(p))p="0"+p.slice(2);return p;}

async function signedAuth(){
 const salt=hex(crypto.getRandomValues(new Uint8Array(16))),date=new Date().toISOString();
 const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(API_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
 const sig=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(date+salt));
 return "HMAC-SHA256 apiKey="+API_KEY+", date="+date+", salt="+salt+", signature="+hex(sig);
}
function checked(result){if(result.error)fail("참가자 문자 데이터를 처리하지 못했습니다.",503);return result.data}
function masked(p){return p.slice(0,3)+"-****-"+p.slice(-4)}
async function authorizeAdmin(request,client){
 const auth=String(request.headers.get("Authorization")||"");
 if(!auth.startsWith("Bearer "))fail("관리자 로그인이 필요합니다.",401);
 const {data,error}=await client.auth.getUser(auth.slice(7));
 if(error||!data?.user?.id)fail("관리자 인증 실패",401);
 const role=checked(await client.from("news_admins").select("user_id").eq("user_id",data.user.id).maybeSingle());
 if(!role)fail("관리자 권한이 없습니다.",403);return data.user.id;
}
async function selectTargets(client,eventId,target,ids){
 const event=checked(await client.from("participant_events").select("id,title,fee_krw,updated_at").eq("id",eventId).maybeSingle());
 if(!event)fail("행사를 찾을 수 없습니다.",404);
 const rows=[];
 for(let offset=0;offset<20000;offset+=500){
  const page=checked(await client.from("participant_registrations").select("id,updated_at,application_status,fee_krw,received_krw,refund_krw,person:participant_people(name,phone,updated_at)").eq("event_id",eventId).order("id").range(offset,offset+499));
  rows.push(...page);if(page.length<500)break;if(offset===19500)fail("대상이 너무 많습니다.",413);
 }
 let chosen;
 const confirmed=r=>r.application_status==="confirmed",paid=r=>r.fee_krw>0&&r.received_krw-r.refund_krw>=r.fee_krw;
 switch(target){
  case "selected":if(!Array.isArray(ids)||!ids.length||ids.length>200||ids.some(x=>!uuid(x))||new Set(ids).size!==ids.length)fail("선택한 참가자를 확인해 주세요.");chosen=rows.filter(x=>ids.includes(x.id));if(chosen.length!==ids.length)fail("선택한 참가자가 행사 명단에 없습니다.");break;
  case "confirmed":chosen=rows.filter(confirmed);break;
  case "unpaid":chosen=rows.filter(r=>confirmed(r)&&r.fee_krw>0&&!paid(r));break;
  case "all":chosen=rows.filter(r=>r.application_status!=="cancelled");break;
  case "cancelled":chosen=rows.filter(r=>r.application_status==="cancelled");break;
  default:fail("발송 대상 유형을 확인해 주세요.");
 }
 const grouped=new Map();let invalid=0;
 for(const r of chosen){
  const phone=koreanPhone(r.person?.phone);
  if(!/^01[016789]\d{7,8}$/.test(phone)){invalid++;continue;}
  if(!grouped.has(phone))grouped.set(phone,{phone,registration_ids:[],names:[]});
  const g=grouped.get(phone);g.registration_ids.push(r.id);g.names.push(r.person?.name||"");
 }
 return {event,chosen:chosen.length,invalid,duplicates:chosen.length-invalid-grouped.size,groups:Array.from(grouped.values()),snapshot:chosen.map(r=>({id:r.id,rv:r.updated_at,pv:r.person?.updated_at})).sort((a,b)=>a.id.localeCompare(b.id))};
}
async function main(request){
 if(request.method==="OPTIONS")return new Response(null,{status:204,headers:{"Access-Control-Allow-Origin":ORIGIN,"Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Allow-Headers":"authorization, apikey, content-type","Vary":"Origin"}});
 if(request.method!=="POST")return response({error:"지원하지 않는 요청입니다."},405);
 if(PROJECT_URL!==EXPECTED||!secretKey())return response({error:"운영 프로젝트 설정 오류"},503);
 try{
  const client=createClient(PROJECT_URL,secretKey(),{auth:{autoRefreshToken:false,persistSession:false}});
  const userId=await authorizeAdmin(request,client);
  const body=await request.json();
  if(!uuid(body.event_id)||!["preview","send"].includes(body.action))fail("행사와 작업을 확인해 주세요.");
  const message=String(body.message||"").trim();
  if(!message||message.length>1000||!message.startsWith("[작가작업실 JEJU]"))fail("발신자 표기와 1~1000자 안내 내용을 확인해 주세요.");
  const digest=await hash(message);
  const {event,groups,chosen,invalid,duplicates,snapshot}=await selectTargets(client,body.event_id,body.target,body.ids);
  if(!["simulation","live"].includes(body.mode))fail("발송 방식을 확인해 주세요.");
  const mode=body.mode;
  if(groups.length>200)fail("유효한 발송 대상은 최대 200개 번호입니다.");
  const entries=await Promise.all(groups.map(async g=>({registration_ids:g.registration_ids,masked:masked(g.phone),number_key:await proof("number:"+g.phone),status:"preparing"})));
  const eligible=liveEligible(groups);
  const args={p_event:body.event_id,p_mode:mode,p_hash:digest,p_recipients:entries};
  const conflicts=checked(await client.rpc("participant_sms_conflicts",args));
  const binding=(requestId,expires)=>JSON.stringify([userId,body.event_id,body.target,mode,digest,event.updated_at,snapshot,entries.map(x=>[x.number_key,x.registration_ids]),requestId,expires]);
  if(body.action==="preview"){
   const requestId=crypto.randomUUID(),expires=Date.now()+300000;
   const preview_token=expires+"."+await proof("preview:"+binding(requestId,expires));
   return response({chosen,recipient_count:groups.length,invalid,duplicate_numbers:duplicates,previous:Number(conflicts.previous||0),pending:Number(conflicts.pending||0),live_available:eligible,simulation:mode==="simulation",request_id:requestId,preview_token,recipients:groups.map(g=>({names:g.names,masked:masked(g.phone),registration_ids:g.registration_ids}))});
  }
  if(!uuid(body.request_id)||body.confirm_noncommercial!==true)fail("발송 확인 정보가 필요합니다.");
  if(!groups.length)fail("유효한 발송 대상이 없습니다.");
  const token=typeof body.preview_token==="string"?body.preview_token.split("."):[];
  const expires=Number(token[0]);
  if(token.length!==2||!Number.isSafeInteger(expires)||expires<Date.now()||expires>Date.now()+300000||!safeEq(token[1],await proof("preview:"+binding(body.request_id,expires))))fail("명단 또는 행사 정보가 변경되었거나 확인 시간이 지났습니다. 발송 대상을 다시 확인하세요.",409);
  if(mode==="live"&&!eligible)fail("실제 문자 발송은 아직 활성화되지 않았거나 승인된 번호 범위를 벗어났습니다.",403);
  const claim=checked(await client.rpc("participant_sms_claim",{...args,p_message:message,p_target:body.target,p_ids:body.target==="selected"?body.ids:[],p_event_version:event.updated_at,p_snapshot:snapshot,p_user:userId,p_request:body.request_id,p_ack:body.ack_duplicate===true}));
  if(!claim?.id){const errors={request:"이미 처리한 발송 요청입니다.",snapshot:"명단 또는 행사 정보가 변경되었습니다. 발송 대상을 다시 확인하세요.",pending:"처리 중인 발송 요청이 있습니다. 발송 이력과 공급자 상태를 확인하세요.",duplicate:"같은 내용의 발송 이력이 있습니다. 재발송 여부를 확인하세요.",admin:"관리자 권한이 없습니다."};fail(errors[claim?.error]||"발송 정보를 다시 확인하세요.",claim?.error==="admin"?403:409);}
  const prep={data:{id:claim.id}};
  let status="simulated",summary={requested:groups.length},resultEntries=entries.map(e=>({...e,status:"simulated"}));
  if(mode==="live"){
   status="unknown";resultEntries=entries.map(e=>({...e,status:"unknown"}));
   try{
    const r=await fetch("https://api.solapi.com/messages/v4/send-many/detail",{method:"POST",headers:{Authorization:await signedAuth(),"Content-Type":"application/json"},body:JSON.stringify({messages:groups.map(g=>({to:g.phone,from:SENDER,text:message,autoTypeDetect:true}))}),signal:AbortSignal.timeout(15000)});
    const data=await r.json().catch(()=>({}));const group=data.groupInfo||data;const c=group.count||{};
    const accepted=Number(c.sentSuccess||0)+Number(c.sentPending||0),failed=Number(c.sentFailed||0);
    summary={requested:groups.length,http_status:r.status,accepted,failed,group_id:typeof group.groupId==="string"?group.groupId:null};
    // Aggregate provider acceptance is not delivery. Mixed outcomes remain unknown per recipient.
    if(r.ok&&accepted>=groups.length&&failed===0){status="accepted";resultEntries=entries.map(e=>({...e,status:"accepted"}))}
    else if(r.ok&&failed>=groups.length&&accepted===0){status="failed";resultEntries=entries.map(e=>({...e,status:"failed"}))}
   }catch{summary={requested:groups.length,provider_response:"unknown"}}
  }
  const final=await client.from("participant_sms_history").update({status,recipients:resultEntries,provider_summary:summary,completed_at:new Date().toISOString()}).eq("id",prep.data.id).select("id").single();
  if(final.error)fail("발송 결과 기록이 확인되지 않습니다. 중복 발송하지 말고 이력을 먼저 확인하세요.",503);
  return response({ok:true,id:prep.data.id,status,recipient_count:groups.length,invalid,duplicate_numbers:duplicates,mode});
 }catch(e){const status=Number(e.status)||500;return response({error:status>=500&&status!==503?"문자 요청 처리 실패":e.status?e.message:"문자 요청 처리 실패"},status)}
}
Deno.serve(main);
