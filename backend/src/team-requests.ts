import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { UserFacingError } from './errors.js';
export type Kind='create'|'merge'|'assign'|'transfer';
export type TeamRequest={id:string;kind:Kind;by:string;role:string;created_at:string;reason:string;login:string;groups:string[];group_id:string;name:string;rep_id:string;from:string;status:'pending'|'applying'|'approved'|'rejected'|'review';decision_by?:string;decision_at?:string;comment?:string};
export type State={requests:TeamRequest[];accounts:Record<string,string>;grants:Record<string,string[]>};
export function requestStore(file:string){
  function read():State {try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e:any){if(e.code!=='ENOENT')throw e;return {requests:[],accounts:{},grants:{}};}}
  function write(s:State){fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});const tmp=file+'.'+randomUUID()+'.tmp';fs.writeFileSync(tmp,JSON.stringify(s,null,2),{mode:0o600});fs.renameSync(tmp,file);}
  let queue:Promise<unknown>=Promise.resolve();
  function serial<T>(fn:()=>Promise<T>):Promise<T>{const p=queue.catch(()=>{}).then(fn);queue=p;return p;}
  return {read,write,serial};
}
export function parseRequest(b:any,by:string,role:string):TeamRequest{
  const val=(k:string,max=100)=>{const v=b?.[k]??'';if(typeof v!=='string'||v.length>max)throw new UserFacingError('Некорректное поле: '+k,400);return v.trim();};
  const kind=val('kind') as Kind; if(!['create','merge','assign','transfer'].includes(kind))throw new UserFacingError('Неизвестный тип заявки.',400);
  const reason=val('reason',1000),login=val('login').toLowerCase(),group_id=val('group_id'),name=val('name',60),rep_id=val('rep_id'),from=val('from');
  const groups=b?.groups??[];if(!Array.isArray(groups)||groups.length>100||groups.some(x=>typeof x!=='string'||!/^SV[1-9]\d*$/.test(x)))throw new UserFacingError('Некорректные группы.',400);
  const unique=[...new Set<string>(groups)];
  if(reason.length<3)throw new UserFacingError('Укажите причину заявки.',400);
  if(kind!=='transfer'&&!/^[a-z0-9._-]{2,40}$/.test(login))throw new UserFacingError('Укажите логин супервайзера (2–40 латинских символов).',400);
  if(kind==='create'&&(!/^SV[1-9]\d*$/.test(group_id)||name.length<2))throw new UserFacingError('Укажите код новой группы SV… и имя.',400);
  if(kind==='merge'&&unique.length<2||kind==='assign'&&!unique.length)throw new UserFacingError('Выберите необходимые группы.',400);
  if(kind==='transfer'&&(!rep_id||!/^SV[1-9]\d*$/.test(from)||!/^SV[1-9]\d*$/.test(group_id)||from===group_id))throw new UserFacingError('Укажите ТП, исходную и целевую группы.',400);
  return {id:randomUUID(),kind,by,role,created_at:new Date().toISOString(),reason,login,groups:unique,group_id,name,rep_id,from,status:'pending'};
}
export function visibleRequests(s:State,login:string,role:string){return s.requests.filter(r=>role==='admin'||(r.by===login&&r.role===role)).reverse();}
export function pending(s:State,id:string){const r=s.requests.find(x=>x.id===id);if(!r)throw new UserFacingError('Заявка не найдена.',404);if(r.status!=='pending')throw new UserFacingError('Заявка уже обработана или требует проверки.',409);return r;}
