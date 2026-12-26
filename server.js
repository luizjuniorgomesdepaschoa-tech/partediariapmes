'use strict';
/** Parte Diaria Digital - servidor local/rede. Requer Node.js 20+. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const ROOT = __dirname;
const { isDeepStrictEqual } = require('node:util');
const { createRepository } = require('./store');
const PUBLIC = path.join(ROOT, 'public');
const USERS_FILE = 'users';
const DRAFTS_FILE = 'drafts';
const STATE_FILE = 'state';
const PORT = Number(process.env.PORT || 8787);
const APP_VERSION = '2.4.28';
process.env.TZ = 'America/Sao_Paulo';
const CARGA_CATEGORY_ORDER = ["DOCUMENTOS E BLOCOS", "ESPARGIDORES", "ETILÔMETROS", "MATERIAL BÉLICO", "RÁDIOS COMUNICADORES", "TASER", "TELEFONIA", "VIATURAS"];
function categoryName(v){return String(v??'').normalize('NFC').trim().replace(/\s+/g,' ').toUpperCase();}
function categoryKey(v){const key=categoryName(v).normalize('NFD').replace(/[\u0300-\u036f]/g,'');return key==='RADIOS COMUNICADORES E CARREGADORES'?'RADIOS COMUNICADORES':key;}
function categoryMap(custom=[],items=[]){const map=new Map();for(const value of [...CARGA_CATEGORY_ORDER,...custom,...items.map(item=>item.categoria)]){const name=categoryName(value),key=categoryKey(name);if(name&&!map.has(key))map.set(key,name);}return map;}

const sessions = new Map();
const failedLogins = new Map();
let state = null;
let revision = 0;
let docs = {}, pendingBackups = [];

function todayISO(d = new Date()) { return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
function defaultState() {
  const now = new Date(); const next = new Date(now); next.setDate(next.getDate()+1);
  return {
    meta: { unit: '3ª Companhia – 14º Batalhão da Polícia Militar do Espírito Santo', command: '5º CPOR', dateStart: todayISO(now), dateEnd: todayISO(next), timeStart: '09:00', timeEnd: '09:00', status: 'EM ANDAMENTO – 24H', lastUpdatedAt: 'Aguardando primeiro lançamento', lastUpdatedBy: '—' },
    users: [], assuncao: { militarAssumiu:'', militarPassou:'', horario:'09h00', situacaoOrdens:'', observacoes:'' },
    carga: [], cargaCategorias: [], cargaHistorico: [], cargaControle: { recebimentoPendente:false, entreguePor:'', entregueEm:'', turnoOrigem:'' }, escalas: [], bus: [], boats: [], infracoes: [],
    abordagens: { caminhoes:0, onibus:0, taxi:0, carros:0, motos:0, pessoas:0 }, recursos: [], alteracoesDiversas: [], abastecimentos: [],
    passagem: { militarPassa:'', militarAssume:'', dataPassagem:todayISO(next), horaPassagem:'09:00', cargaConferidaRecebimento:false, confirmadoPor:'', confirmadoEm:'', observacaoFinal:'' }, auditoria: [], partesFinalizadas: []
  };
}
// Compatibilidade com a API existente: documentos agora são mantidos no
// escopo da transação do PostgreSQL, nunca em arquivos locais.
function readJSON(key, fallback) { return Object.hasOwn(docs,key) ? docs[key] : fallback; }
function atomicJSON(key, value) { docs[key] = value; }
function archiveReport(report) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(report.id||''))) throw new Error('Identificador inválido.');
  // O snapshot completo entra na mesma transação de encerramento.
  // HTML/PDF pode ser consultado pela rota autenticada de arquivo.
}
function getUsers() { return readJSON(USERS_FILE, []); }
function publicUser(u) { return { id:u.id, username:u.username, email:u.username, rankName:u.rankName, display_name:u.rankName, rank:u.rank||'', fullName:u.fullName||'', warName:u.warName||'', roleLabel:u.roleLabel, role_label:u.roleLabel, isAdmin:!!u.isAdmin, is_admin:!!u.isAdmin, disabled:!!u.disabled, regDemo:u.registration || '', registration:u.registration || '' }; }
function redactHistory(value){
  if(!value || typeof value!=='object')return;
  for(const k of Object.keys(value)){if(k==='auditoria'||k==='cargaHistorico')value[k]=[];else redactHistory(value[k]);}
}
function visibleStateFor(user) {
  const out=JSON.parse(JSON.stringify({...state, partesFinalizadas:[]}));
  const archives=(state.partesFinalizadas||[]).filter(r=>user.isAdmin||r.finalizadoPorId===user.id);
  out.partesFinalizadas=archives.map(({snapshot,...r})=>({...r,snapshot:{meta:{dateStart:snapshot?.meta?.dateStart||'',dateEnd:snapshot?.meta?.dateEnd||''}}}));
  if(!user.isAdmin)redactHistory(out);
  return out;
}
function auditEntry(user,modulo,acao){return {id:crypto.randomUUID(),dataHora:new Date().toLocaleString('pt-BR'),militar:user.rankName,militarId:user.id,modulo,acao};}
function appendHistory(old,added,user){const ids=new Set((old||[]).map(x=>x.id));return [...(added||[]).filter(x=>x&&x.id&&!ids.has(x.id)).map(x=>({...x,militar:user.rankName,responsavel:user.rankName,dataHora:new Date().toLocaleString('pt-BR')})),...(old||[])];}
function validateBU(next,old){const seen=new Set();const previous=new Map((old.bus||[]).map(x=>[x.id,x.numero]));for(const b of next.bus||[]){const n=String(b.numero||'');if(previous.get(b.id)!==b.numero&&!/^[0-9]{8}$/.test(n))return 'O BU deve conter exatamente 8 algarismos.';if(seen.has(n))return 'BU duplicado.';seen.add(n);}return '';}
// Permission is based on the server-recorded creator and active shift.
const supportCategories = new Set(['VIATURAS','DOCUMENTOS E BLOCOS']);
function canManageOwnSupport(item,u){
 return !!item && !u.isAdmin && item.novoTurno===true && item.incluidoPorId===u.id && supportCategories.has(item.categoria);
}
function ownSupportChange(current,u,b){
 const item=(current.carga||[]).find(c=>c.id===b.itemId);
 if(!canManageOwnSupport(item,u))return {status:403,error:'Somente o autor pode editar ou excluir seu material de apoio no serviço atual.'};
 const action=b.action, reason=String(b.justificativa||'').trim().toUpperCase();
 if(!['edit','delete'].includes(action)||reason.length<5||reason.length>2000)return {status:400,error:'Informe uma justificativa válida (5 a 2000 caracteres).'};
 const before=JSON.parse(JSON.stringify(item)), next=JSON.parse(JSON.stringify(current));
 const now=new Date(),ts=now.toLocaleString('pt-BR');
 const actor=u.rankName+(u.registration?' – RG '+u.registration:'');
 let after=null;
 if(action==='edit'){
   const d=b.fields||{}, upper=k=>String(d[k]??'').trim().toUpperCase();
   const codigo=upper('codigo'),categoria=upper('categoria'),descricao=upper('descricao'),caracteristicas=upper('caracteristicas'),unidade=upper('unidade'),status=upper('status'),q=Number(d.quantidade);
   if(!supportCategories.has(categoria)||!codigo||codigo.length>80||!descricao||descricao.length>400||caracteristicas.length>800||!unidade||unidade.length>40||!['DISPONÍVEL','INDISPONÍVEL','EM MANUTENÇÃO','BAIXADA',String(before.status||'').toUpperCase()].includes(status)||d.quantidade===''||d.quantidade==null||!Number.isSafeInteger(q)||q<0)return {status:400,error:'Dados de material inválidos.'};
   if(next.carga.some(c=>c.id!==item.id&&String(c.codigo||'').trim().toUpperCase()===codigo))return {status:400,error:'Código já cadastrado.'};
   after=next.carga.find(c=>c.id===item.id);
   Object.assign(after,{codigo,categoria,descricao,caracteristicas,unidade,status,qtdAtual:q,qtdPadrao:q,justificativa:reason,editadoTurno:true,alteradoTurno:true,statusAlteradoTurno:true,conferidoTurno:true,recebimentoPendente:false,conferidoPor:u.rankName,conferidoEm:ts});
 }else next.carga=next.carga.filter(c=>c.id!==item.id);
 next.carga.sort((a,b)=>String(a.categoria||'').localeCompare(String(b.categoria||''),'pt-BR')||String(a.descricao||'').localeCompare(String(b.descricao||''),'pt-BR'));
 next.cargaControle=next.cargaControle||{};
 next.cargaControle.recebimentoPendente=next.carga.some(c=>c.recebimentoPendente);
 if(next.cargaControle.conferencias)delete next.cargaControle.conferencias.passagem;
 const tipo=action==='edit'?'EDIÇÃO':'EXCLUSÃO';
 const describe=c=>`${c.codigo} | ${c.categoria} | ${c.descricao} | ${c.caracteristicas||''} | ${c.qtdAtual} ${c.unidade} | ${c.status}`;
 const event={id:crypto.randomUUID(),tipo,itemId:item.id,itemDescricao:after?.descricao||before.descricao,quantidadeAnterior:Number(before.qtdAtual),quantidadeConfirmada:after?Number(after.qtdAtual):0,diferenca:(after?Number(after.qtdAtual):0)-Number(before.qtdAtual),situacaoAnterior:before.status,situacaoConfirmada:after?.status||'EXCLUÍDO',infoAnterior:describe(before),infoAtualizada:after?describe(after):'RETIRADO DA CARGA ATIVA',registroAnterior:before,registroAtualizado:after,justificativa:reason,responsavel:actor,responsavelId:u.id,dataHora:ts,dataHoraISO:now.toISOString()};
 next.cargaHistorico=[event,...(next.cargaHistorico||[])];
 next.auditoria=[auditEntry(u,'III – MATERIAL E CARGA',`${tipo} DE MATERIAL: ${event.infoAnterior} → ${event.infoAtualizada}. JUSTIFICATIVA: ${reason}`),...(next.auditoria||[])];
 next.alteracoesDiversas=[...(next.alteracoesDiversas||[]),{id:crypto.randomUUID(),origemCargaId:event.id,tipoCarga:tipo,descricao:`MATERIAL ${after?'EDITADO':'EXCLUÍDO'} POR ${actor}. ANTES: ${event.infoAnterior}. DEPOIS: ${event.infoAtualizada}. JUSTIFICATIVA: ${reason}`.toUpperCase(),autor:u.rankName,autorId:u.id,dataHora:ts}];
 next.meta={...next.meta,lastUpdatedAt:ts,lastUpdatedBy:u.rankName};
 return {next};
}
function reconcileCarga(next,old,u){
 const before=new Map((old.carga||[]).map(x=>[x.id,x]));const after=next.carga||[];const events=[];const audit=[];
 if(!Array.isArray(next.carga))return {error:'Carga inválida.'};
 if(!u.isAdmin){
   if(!jsonSame(next.cargaCategorias,old.cargaCategorias))return {error:'Categorias são administradas exclusivamente pela administração.'};
   if([...before.keys()].some(id=>!after.some(c=>c.id===id)))return {error:'Exclusão de materiais é exclusiva da administração.'};
 }
 const ids=new Set(), existingCodes=new Set([...before.values()].map(c=>String(c.codigo||'').trim().toUpperCase())), addedCodes=new Set();
 for(const c of after){if(!c.id||ids.has(c.id))return {error:'Identificador de material duplicado ou inválido.'};ids.add(c.id);}
 const allowedCategories=new Set(['VIATURAS','DOCUMENTOS E BLOCOS']);
 for(const c of after.filter(c=>!before.has(c.id))){
   if(u.isAdmin)continue;
   const code=String(c.codigo||'').trim().toUpperCase(), description=String(c.descricao||'').trim().toUpperCase(), reason=String(c.justificativa||'').trim().toUpperCase();
   const category=String(c.categoria||'').trim().toUpperCase(), status=String(c.status||'').trim().toUpperCase(), unit=String(c.unidade||'').trim().toUpperCase(), features=String(c.caracteristicas||'').trim().toUpperCase();
   const q=Number(c.qtdAtual);
   if(!allowedCategories.has(category))return {error:'Inclusão por perfil comum restrita a viaturas e documentos/blocos. Demais categorias: administração.'};
   if(!code||code.length>80||!description||description.length>400||features.length>800||!unit||unit.length>40||reason.length<5||reason.length>2000||!Number.isSafeInteger(q)||q<=0||!['DISPONÍVEL','INDISPONÍVEL','EM MANUTENÇÃO','BAIXADA'].includes(status))return {error:'Preencha código, descrição, quantidade positiva, unidade, situação e justificativa válida.'};
   if(existingCodes.has(code)||addedCodes.has(code))return {error:'Código de material já cadastrado.'};addedCodes.add(code);
   const now=new Date(), ts=now.toLocaleString('pt-BR');
   Object.assign(c,{codigo:code,categoria:category,descricao:description,caracteristicas:features,unidade:unit,qtdPadrao:q,qtdAtual:q,status,justificativa:reason,novoTurno:true,editadoTurno:false,alteradoTurno:true,statusAlteradoTurno:true,conferidoTurno:true,recebimentoPendente:false,conferidoPor:u.rankName,conferidoEm:ts,recebimentoConfirmadoPor:u.rankName,recebimentoConfirmadoEm:ts,incluidoPor:u.rankName,incluidoPorId:u.id,incluidoEm:ts});
   const actor=u.rankName+(u.registration?' – RG '+u.registration:'');
   const event={id:crypto.randomUUID(),tipo:'INCLUSÃO',itemId:c.id,itemDescricao:c.descricao,quantidadeAnterior:0,quantidadeConfirmada:q,diferenca:q,situacaoAnterior:'NÃO CADASTRADO',situacaoConfirmada:status,infoAnterior:'ITEM NÃO CADASTRADO',infoAtualizada:`${code} | ${category} | ${description} | ${features} | ${q} ${unit} | ${status}`,justificativa:reason,responsavel:actor,responsavelId:u.id,dataHora:ts,dataHoraISO:now.toISOString()};
   events.push(event);audit.push(auditEntry(u,'III – MATERIAL E CARGA',`INCLUSÃO DE MATERIAL: ${event.infoAtualizada}. JUSTIFICATIVA: ${reason}`));
   next.alteracoesDiversas=next.alteracoesDiversas||[];next.alteracoesDiversas.push({id:crypto.randomUUID(),origemCargaId:event.id,descricao:`INCLUÍDO À CARGA GERAL POR ${actor}: ${description} (CÓDIGO ${code}), ${q} ${unit}, SITUAÇÃO: ${status}. JUSTIFICATIVA: ${reason}`.toUpperCase(),autor:u.rankName,autorId:u.id,dataHora:ts});
   if(next.cargaControle?.conferencias)delete next.cargaControle.conferencias.passagem;
 }
 for(const c of after){const prev=before.get(c.id);const q=Number(c.qtdAtual);if(!Number.isSafeInteger(q)||q<0||!Number.isSafeInteger(Number(c.qtdPadrao))||Number(c.qtdPadrao)<0)return {error:'Quantidade inválida.'};if(!prev){if(u.isAdmin){c.statusAlteradoTurno=false;c.novoTurno=false;c.editadoTurno=false;for(const k of ['incluidoPor','incluidoPorId','incluidoEm'])delete c[k];}continue;}c.novoTurno=prev.novoTurno===true;c.editadoTurno=prev.editadoTurno===true;for(const k of ['incluidoPor','incluidoPorId','incluidoEm']){if(Object.hasOwn(prev,k))c[k]=prev[k];else delete c[k];}const oldQ=Number(prev.qtdAtual);
   c.statusAlteradoTurno=prev.statusAlteradoTurno===true || (!u.isAdmin && c.status!==prev.status);
   if(!u.isAdmin && ['codigo','categoria','descricao','caracteristicas','unidade'].some(k=>!jsonSame(c[k],prev[k])))return {error:'Edição do cadastro é exclusiva da administração.'};
   if(q!==oldQ||c.status!==prev.status||Number(c.qtdPadrao)!==Number(prev.qtdPadrao)){
     const reason=String(c.justificativa||'').trim();if(!u.isAdmin&&reason.length<5)return {error:'Justificativa obrigatória para alterar quantidade ou situação.'};
     if(!u.isAdmin){c.qtdPadrao=q;c.alteradoTurno=true;c.conferidoTurno=true;c.conferidoPor=u.rankName;c.conferidoEm=new Date().toLocaleString('pt-BR');if(next.cargaControle?.conferencias)delete next.cargaControle.conferencias.passagem;}
     const event={id:crypto.randomUUID(),itemId:c.id,itemDescricao:c.descricao,quantidadeAnterior:Number(prev.qtdPadrao),quantidadeConfirmada:q,diferenca:q-Number(prev.qtdPadrao),situacaoAnterior:prev.status,situacaoConfirmada:c.status,infoAnterior:`SALDO ANTERIOR: ${prev.qtdPadrao} | QTD. ATUAL: ${oldQ} | SITUAÇÃO: ${prev.status}`,infoAtualizada:`QTD: ${q} | SITUAÇÃO: ${c.status} | DIFERENÇA: ${q-Number(prev.qtdPadrao)}`,justificativa:reason||'EDIÇÃO ADMINISTRATIVA DO CADASTRO',responsavel:u.rankName,responsavelId:u.id,dataHora:new Date().toLocaleString('pt-BR'),dataHoraISO:new Date().toISOString()};events.push(event);
     if(!u.isAdmin){next.alteracoesDiversas=next.alteracoesDiversas||[];next.alteracoesDiversas.push({id:crypto.randomUUID(),origemCargaId:event.id,descricao:`${c.descricao}: ${event.infoAnterior}; ${event.infoAtualizada}. JUSTIFICATIVA: ${event.justificativa}`.toUpperCase(),autor:u.rankName,autorId:u.id,dataHora:event.dataHora});}
   }else c.alteradoTurno=!!prev.alteradoTurno;
 }
 for(const phase of ['recebimento','passagem']){
   const entry=next.cargaControle?.conferencias?.[phase],prior=old.cargaControle?.conferencias?.[phase];
   if(entry&&!jsonSame(entry,prior)){
     if(u.isAdmin)return {error:'A conferência é reservada ao responsável pelo serviço.'};
     if(after.some(c=>Number(c.qtdAtual)!==Number(c.qtdPadrao)))return {error:'Há divergências de quantidade pendentes.'};
     const ts=new Date().toLocaleString('pt-BR');next.cargaControle.conferencias[phase]={militar:u.rankName,militarId:u.id,dataHora:ts};
     audit.push(auditEntry(u,'III – MATERIAL E CARGA','CONFERÊNCIA DE '+phase.toUpperCase()+' CONFIRMADA.'));
   }
 }
 const notes=new Map((next.alteracoesDiversas||[]).map(x=>[x.id,x]));for(const a of old.alteracoesDiversas||[]){const b=notes.get(a.id);if(!b||b.descricao!==a.descricao){audit.push(auditEntry(u,'IX – ALTERAÇÕES DIVERSAS',`${b?'EDIÇÃO':'EXCLUSÃO'} DA OBSERVAÇÃO ${a.id}: ORIGINAL: ${a.descricao}${b?' | NOVO: '+b.descricao:''}`));}}
 return {events,audit};
}
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}
function verifyPassword(password, user) {
  const derived = crypto.scryptSync(password, user.salt, 64);
  const expected = Buffer.from(user.passwordHash, 'hex');
  return expected.length === derived.length && crypto.timingSafeEqual(expected, derived);
}
function send(res, status, data, headers={}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': typeof data === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff', ...headers });
  res.end(body);
}
async function readBody(req, limit=4*1024*1024) {
  limit=Math.min(limit,4*1024*1024);
  let parsed;try{parsed=req.body;}catch{throw Object.assign(new Error('JSON inválido.'),{status:400});}
  if(parsed !== undefined){
    const raw=Buffer.isBuffer(parsed)?parsed.toString('utf8'):typeof parsed==='string'?parsed:JSON.stringify(parsed);
    if(Buffer.byteLength(raw)>limit) throw Object.assign(new Error('Requisição muito grande.'),{status:413});
    try{return JSON.parse(raw||'{}');}catch{throw Object.assign(new Error('JSON inválido.'),{status:400});}
  }
  let size=0;const chunks=[];
  for await(const chunk of req){ const buf=Buffer.from(chunk);size+=buf.length;if(size>limit)throw Object.assign(new Error('Requisição muito grande.'),{status:413});chunks.push(buf); }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');}catch{throw Object.assign(new Error('JSON inválido.'),{status:400});}
}
function cookie(req,name) {
  const s=req.headers.cookie||''; const item=s.split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='));
  try{return item?decodeURIComponent(item.slice(name.length+1)):'';}catch{return '';}
}
function sessionKey(token){return crypto.createHash('sha256').update(token||'').digest('hex');}
function cookieSecure(){ return process.env.VERCEL==='1'||process.env.NODE_ENV==='production'?'; Secure':''; }
function currentUser(req) {
  const token=sessionKey(cookie(req,'pd_session')); const sess=sessions.get(token); if(!sess) return null;
  if(!sess.lastSeen || Date.now()-sess.lastSeen>60000){ sessions.delete(token); return null; }
  const u=getUsers().find(x=>x.id===sess.userId && !x.disabled); return u || null;
}
function requireUser(req,res) { const u=currentUser(req); if(!u) { send(res,401,{error:'Sessão expirada. Entre novamente.'}); return null; } return u; }
function requireAdmin(req,res) { const u=requireUser(req,res); if(!u) return null; if(!u.isAdmin){ send(res,403,{error:'Acesso restrito ao administrador.'}); return null; } return u; }
async function saveStateFile() { docs[STATE_FILE]={revision,state,updatedAt:new Date().toISOString()}; }
function createBackup(reason='manual') {
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const filename='parte-diaria-'+stamp+'-'+crypto.randomBytes(3).toString('hex')+'.json';
  const snapshot={application:'Parte Diaria Digital',version:APP_VERSION,createdAt:new Date().toISOString(),reason,revision,state,users:getUsers(),drafts:readJSON(DRAFTS_FILE,{})};
  pendingBackups.push({filename,snapshot:JSON.parse(JSON.stringify(snapshot))});
  return {filename,networkOk:true,storage:'postgresql'};
}
function isNewer(a,b) { const pa=String(a).split('.').map(Number), pb=String(b).split('.').map(Number); for(let i=0;i<3;i++){ if((pa[i]||0)>(pb[i]||0)) return true; if((pa[i]||0)<(pb[i]||0)) return false; } return false; }
function jsonSame(a,b) { return isDeepStrictEqual(a,b); }
function mergeConcurrentState(base, incoming, current) {
  const merged=JSON.parse(JSON.stringify(current)); const conflicts=[];
  const keys=new Set([...Object.keys(base||{}),...Object.keys(incoming||{})]);
  for(const key of keys) {
    if(key==='users') continue;
    if(key==='auditoria' || key==='partesFinalizadas') {
      const byId=new Map(); for(const item of [...(current[key]||[]),...(incoming[key]||[])]) byId.set(item.id||JSON.stringify(item),item);
      merged[key]=[...byId.values()].sort((a,b)=>String(b.id||'').localeCompare(String(a.id||''))); continue;
    }
    if(key==='meta') {
      merged.meta={...(current.meta||{})}; const fields=new Set([...Object.keys(base?.meta||{}),...Object.keys(incoming?.meta||{})]);
      for(const field of fields) {
        const old=base?.meta?.[field], next=incoming?.meta?.[field], now=current?.meta?.[field];
        if(!jsonSame(old,next)) { if(!jsonSame(old,now)&&!jsonSame(next,now)) conflicts.push(`meta.${field}`); else merged.meta[field]=next; }
      }
      continue;
    }
    const old=base?.[key], next=incoming?.[key], now=current?.[key];
    if(!jsonSame(old,next)) { if(!jsonSame(old,now)&&!jsonSame(next,now)) conflicts.push(key); else merged[key]=next; }
  }
  return {merged,conflicts};
}
function getCurrentVersion() { return APP_VERSION; }
async function route(req,res) {
  const url=new URL(req.url,'http://localhost');const p=url.pathname;
  if(p==='/api/cron/backup' && req.method==='GET')return send(res,200,{ok:true});
  if(p==='/health')return send(res,200,{ok:true,version:APP_VERSION,database:'connected'});
  if(p==='/primeiro-acesso' || p==='/api/setup-admin')return send(res,403,{error:'Configuração inicial somente pelas variáveis de ambiente do servidor.'});
  if(p.startsWith('/api/archive/') && req.method==='GET'){
    const u=requireUser(req,res);if(!u)return;
    const id=p.slice('/api/archive/'.length);
    const report=(state.partesFinalizadas||[]).find(r=>r.id===id&&(u.isAdmin||r.finalizadoPorId===u.id));
    if(!report)return send(res,404,{error:'Parte arquivada não encontrada.'});
    return send(res,200,{report});
  }
  if(p==='/api/login' && req.method==='POST') {
    const b=await readBody(req,20000); const username=String(b.username||'').trim(); const password=String(b.password||''); const ip=(process.env.VERCEL==='1'?String(req.headers['x-forwarded-for']||'').split(',')[0]:req.socket?.remoteAddress)||'unknown'; const attemptKey=crypto.createHash('sha256').update(ip+'|'+username).digest('hex');
    if(username.length<6 || password.length<6) return send(res,400,{error:'Login e senha devem ter no mínimo 6 caracteres.'});
    const lock=failedLogins.get(attemptKey); if(lock && lock.until>Date.now()) return send(res,429,{error:'Muitas tentativas. Aguarde 15 minutos.'});
    const user=getUsers().find(x=>x.username===username && !x.disabled);
    if(!user || !verifyPassword(password,user)) { const count=(lock?.count||0)+1; failedLogins.set(attemptKey,{count,until:count>=5?Date.now()+15*60*1000:0,updatedAt:Date.now()}); return send(res,401,{error:'Login ou senha inválidos.'}); }
    for(const [oldToken,session] of sessions.entries()) if(!session.lastSeen || Date.now()-session.lastSeen>60000) sessions.delete(oldToken);
    const active=[...sessions.entries()].find(([,session])=>session.userId===user.id);
    if(active) return send(res,409,{error:'Este militar já possui uma sessão ativa em outro computador. Aguarde a expiração por inatividade ou solicite ao administrador o encerramento.'});
    failedLogins.delete(attemptKey); const token=crypto.randomBytes(32).toString('hex'); sessions.set(sessionKey(token),{userId:user.id,createdAt:new Date().toISOString(),lastSeen:Date.now()});
    return send(res,200,{user:publicUser(user)},{'Set-Cookie':`pd_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${cookieSecure()}`});
  }
  if(p==='/api/me' && req.method==='GET') { const u=currentUser(req); return send(res,200,{user:u?publicUser(u):null}); }
  if(p==='/api/heartbeat' && req.method==='POST') {
    const token=sessionKey(cookie(req,'pd_session')); const sess=sessions.get(token);
    if(!sess || !currentUser(req)) return send(res,401,{error:'Sessão expirada. Faça login novamente.'});
    sess.lastSeen=Date.now(); return send(res,200,{ok:true,expiresInSeconds:60});
  }
  if(p==='/api/change-password' && req.method==='POST') { const u=requireUser(req,res); if(!u)return; const b=await readBody(req,12000); const current=String(b.currentPassword||''), next=String(b.newPassword||''), confirm=String(b.confirmPassword||''); if(!verifyPassword(current,u)) return send(res,400,{error:'A senha atual está incorreta.'}); if(next.length<6) return send(res,400,{error:'A nova senha deve ter pelo menos 6 caracteres.'}); if(next!==confirm) return send(res,400,{error:'A confirmação da nova senha não confere.'}); const hp=hashPassword(next); const all=getUsers(); const idx=all.findIndex(x=>x.id===u.id); if(idx<0)return send(res,404,{error:'Usuário não encontrado.'}); all[idx]={...all[idx],salt:hp.salt,passwordHash:hp.hash,passwordChangedAt:new Date().toISOString()}; atomicJSON(USERS_FILE,all); return send(res,200,{ok:true}); }
  if(p==='/api/logout' && req.method==='POST') { const token=sessionKey(cookie(req,'pd_session')); sessions.delete(token); return send(res,200,{ok:true},{'Set-Cookie':`pd_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${cookieSecure()}`}); }
  if(p==='/api/admin/sessions' && req.method==='GET') { const admin=requireAdmin(req,res); if(!admin)return; const all=getUsers(); return send(res,200,{sessions:[...sessions.entries()].map(([token,session])=>{const u=all.find(x=>x.id===session.userId);return {userId:session.userId,rankName:u?.rankName||'Usuário indisponível',username:u?.username||'',createdAt:session.createdAt||'',lastSeen:session.lastSeen||0};})}); }
  if(p==='/api/admin/session/close' && req.method==='POST') { const admin=requireAdmin(req,res); if(!admin)return; const b=await readBody(req,10000); const target=String(b.userId||''); if(!target)return send(res,400,{error:'Informe o usuário da sessão.'}); let closed=0; for(const [token,session] of sessions.entries()) if(session.userId===target){sessions.delete(token);closed++;} return send(res,200,{ok:true,closed}); }
  if(p==='/api/draft' && req.method==='GET') {
    const u=requireUser(req,res); if(!u)return;
    const drafts=readJSON(DRAFTS_FILE,{}); return send(res,200,{drafts:drafts[u.id]||{}});
  }
  if(p==='/api/draft' && req.method==='PUT') {
    const u=requireUser(req,res); if(!u)return;
    const b=await readBody(req,2*1024*1024), module=String(b.module||'').slice(0,80);
    if(!/^[A-Za-z0-9_-]{1,80}$/.test(module) || ['constructor','prototype','__proto__'].includes(module) || !b.fields || typeof b.fields!=='object' || Array.isArray(b.fields)) return send(res,400,{error:'Rascunho inválido.'});
    const drafts=readJSON(DRAFTS_FILE,{}); drafts[u.id]=drafts[u.id]||{};
    const clean={}; for(const [k,v] of Object.entries(b.fields)){ if(typeof k==='string' && !['constructor','prototype','__proto__'].includes(k) && k.length<120 && typeof v==='string' && v.length<20000) clean[k]=v; }
    drafts[u.id][module]={fields:clean,updatedAt:new Date().toISOString()};
    atomicJSON(DRAFTS_FILE,drafts); return send(res,200,{ok:true,updatedAt:drafts[u.id][module].updatedAt});
  }
  if(p==='/api/state' && req.method==='GET') { const u=requireUser(req,res); if(!u)return; return send(res,200,{revision,state:visibleStateFor(u),users:getUsers().filter(person=>!person.disabled).map(publicUser)}); }
  if(p==='/api/carga/own-support' && req.method==='POST') {
    const u=requireUser(req,res);if(!u)return;const b=await readBody(req,30000);
    if(Number(b.revision)!==revision)return send(res,409,{error:'A carga foi atualizada em outro computador. Atualize e tente novamente.',revision,state:visibleStateFor(u)});
    const result=ownSupportChange(state,u,b);if(result.error)return send(res,result.status,{error:result.error});
    state=result.next;revision++;await saveStateFile();
    return send(res,200,{ok:true,revision,state:visibleStateFor(u)});
  }
  if(p==='/api/state' && req.method==='PUT') {
    const u=requireUser(req,res); if(!u)return; const b=await readBody(req); if(!b.state || typeof b.state!=='object') return send(res,400,{error:'Dados inválidos.'});
    let incoming=b.state; delete incoming.users;
    const old=state;const existingArchives=Array.isArray(old.partesFinalizadas)?old.partesFinalizadas:[];
    let next;
    const newAudit=incoming.auditoria||[],newCargaHistory=incoming.cargaHistorico||[];
    delete incoming.auditoria;delete incoming.cargaHistorico;delete incoming.partesFinalizadas;
    if(Number(b.revision)!==revision) {
      if(!b.baseState || typeof b.baseState!=='object') return send(res,409,{error:'Os dados foram alterados em outro computador.',revision,state:visibleStateFor(u)});
      const base={...b.baseState};delete base.auditoria;delete base.cargaHistorico;delete base.partesFinalizadas;
      const merged=mergeConcurrentState(base,incoming,old);
      if(merged.conflicts.length) return send(res,409,{error:'Outro computador alterou o mesmo módulo. A versão mais recente foi preservada.',conflicts:merged.conflicts,revision,state:visibleStateFor(u)});
      next=merged.merged;
    } else next=incoming;
    const error=validateBU(next,old);if(error)return send(res,400,{error});
    if((next.bus||[]).some(b=>b.tco!==undefined&&typeof b.tco!=='boolean'))return send(res,400,{error:'Indicador TCO inválido.'});
    const orders=next.assuncao?.situacaoOrdens; if(orders!==old.assuncao?.situacaoOrdens && !['','COM ALTERAÇÃO','SEM ALTERAÇÃO'].includes(orders))return send(res,400,{error:'Situação das ordens inválida.'});
    const result=reconcileCarga(next,old,u);if(result.error)return send(res,400,{error:result.error});
    const buAudit=[];const beforeBU=new Map((old.bus||[]).map(b=>[b.id,b]));const afterBU=new Map((next.bus||[]).map(b=>[b.id,b]));
    for(const [id,b] of afterBU){const before=beforeBU.get(id);if(!before)buAudit.push(auditEntry(u,'IV – Registro Diário de BU',`Registrado BU ${b.numero}${b.tco?' (TCO)':''}.`));else if(!jsonSame(before,b))buAudit.push(auditEntry(u,'IV – Registro Diário de BU',`Editado BU ${before.numero} → ${b.numero}. TCO: ${before.tco===true?'SIM':'NÃO'} → ${b.tco===true?'SIM':'NÃO'}.`));}
    for(const [id,b] of beforeBU)if(!afterBU.has(id))buAudit.push(auditEntry(u,'IV – Registro Diário de BU',`Excluído BU ${b.numero}.`));
    next.auditoria=[...buAudit,...result.audit,...appendHistory(old.auditoria,newAudit.filter(a=>a.modulo!=='IV – Registro Diário de BU'),u)];
    next.cargaHistorico=[...result.events,...appendHistory(old.cargaHistorico,newCargaHistory,u)];
    next.partesFinalizadas=existingArchives;
    state=next;
    revision++; await saveStateFile(); return send(res,200,{ok:true,revision,state:visibleStateFor(u),users:getUsers().filter(person=>!person.disabled).map(publicUser),updatedAt:new Date().toISOString()});
  }
  if(p==='/api/finalize' && req.method==='POST') {
    const u=requireUser(req,res); if(!u)return;
    const b=await readBody(req,12*1024*1024);
    if(Number(b.expectedRevision)!==revision) return send(res,409,{error:'A Parte Diária foi atualizada em outro computador. Os dados mais recentes foram carregados; confira os lançamentos antes de finalizar novamente.',revision,state:visibleStateFor(u)});
    if(!u.isAdmin && (state.carga||[]).some(c=>Number(c.qtdAtual)!==Number(c.qtdPadrao)))return send(res,400,{error:'Existem divergências de quantidade pendentes.'});
    if(!u.isAdmin && (state.carga||[]).length && (!state.cargaControle?.conferencias?.recebimento || !state.cargaControle?.conferencias?.passagem))return send(res,400,{error:'Confirme a conferência de recebimento e passagem do turno antes de finalizar.'});
    const snapshot=JSON.parse(JSON.stringify(state));delete snapshot.partesFinalizadas;delete snapshot.users;delete snapshot.auditoria;delete snapshot.cargaHistorico;
    if(!snapshot || typeof snapshot!=='object' || !snapshot.meta || !snapshot.assuncao) return send(res,400,{error:'Snapshot da Parte Diária inválido.'});
    const now=new Date(); const iso=now.toISOString();
    const countKeys=['carga','escalas','bus','boats','infracoes','recursos','alteracoesDiversas','abastecimentos'];
    const recordCount=countKeys.reduce((sum,k)=>sum+(Array.isArray(snapshot[k])?snapshot[k].length:0),0);
    const report={
      id:'pd_'+now.getTime()+'_'+crypto.randomBytes(4).toString('hex'),
      dataReferencia:`${snapshot.meta.dateStart||'—'} a ${snapshot.meta.dateEnd||'—'}`,
      periodo:`${snapshot.meta.timeStart||''} às ${snapshot.meta.timeEnd||''}`,
      finalizadoPor:u.rankName, finalizadoPorId:u.id,
      finalizadoEm:now.toLocaleDateString('pt-BR')+' às '+now.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}),
      finalizadoEmISO:iso, registros:recordCount, snapshot
    };
    const archives=Array.isArray(state.partesFinalizadas)?state.partesFinalizadas:[];
    // Não libera o próximo turno se a cópia local não puder ser criada.
    try{archiveReport(report);}catch(e){console.error('Falha no arquivo de PD:',e.message);return send(res,500,{error:'Não foi possível preparar o arquivo no banco. A parte permanece aberta.'});}
    state.partesFinalizadas=[report,...archives];
    const oldMeta=state.meta||{}; const oldAudit=Array.isArray(state.auditoria)?state.auditoria:[];
    const next=defaultState(); next.meta.unit=oldMeta.unit||next.meta.unit; next.meta.command=oldMeta.command||next.meta.command;
    // Material e carga é patrimônio contínuo da unidade: não é zerado ao arquivar a Parte Diária.
    next.carga=Array.isArray(state.carga)?JSON.parse(JSON.stringify(state.carga)):[];
    next.cargaCategorias=Array.isArray(state.cargaCategorias)?JSON.parse(JSON.stringify(state.cargaCategorias)):[];
    next.cargaHistorico=Array.isArray(state.cargaHistorico)?JSON.parse(JSON.stringify(state.cargaHistorico)):[];
    next.cargaControle={recebimentoPendente:next.carga.length>0,entreguePor:u.rankName,entregueEm:report.finalizadoEm,turnoOrigem:report.dataReferencia};
    next.carga.forEach(item=>{item.recebimentoPendente=true;item.recebimentoConfirmadoPor='';item.recebimentoConfirmadoEm='';item.conferidoTurno=false;item.alteradoTurno=false;item.statusAlteradoTurno=false;item.novoTurno=false;item.editadoTurno=false;});
    next.meta.status='EM ANDAMENTO – 24H'; next.meta.lastUpdatedAt=report.finalizadoEm; next.meta.lastUpdatedBy=u.rankName;
    next.partesFinalizadas=state.partesFinalizadas;
    next.auditoria=[{id:'aud_'+now.getTime()+'_'+crypto.randomBytes(3).toString('hex'),dataHora:report.finalizadoEm,militar:u.rankName,modulo:'Finalização de Parte Diária',acao:`Parte ${report.dataReferencia} finalizada e arquivada. Nova parte iniciada automaticamente.`},...oldAudit];
    state=next; revision++; await saveStateFile();
    return send(res,200,{ok:true,report:{id:report.id,finalizadoPor:report.finalizadoPor,finalizadoEm:report.finalizadoEm},revision,state:visibleStateFor(u),users:getUsers().filter(person=>!person.disabled).map(publicUser)});
  }
  if(p==='/api/users' && req.method==='POST') {
    const admin=requireAdmin(req,res); if(!admin)return;
    const b=await readBody(req,30000), username=String(b.username||'').trim(), password=String(b.password||'');
    const rank=String(b.rank||'').trim().toUpperCase(), warName=String(b.warName||'').trim().toUpperCase();
    const rankName=String(b.displayName||`${rank} ${warName}`).trim().toUpperCase(), roleLabel=String(b.roleLabel||'Militar autorizado').trim(), registration=String(b.registration||'').trim();
    if(!/^[A-Za-z0-9]{6,}$/.test(username)) return send(res,400,{error:'O login deve ter no mínimo 6 caracteres, usando letras e/ou números.'});
    if(password.length<6) return send(res,400,{error:'A senha inicial deve ter pelo menos 6 caracteres.'});
    if(!rankName) return send(res,400,{error:'Informe o nome/posto/graduação.'});
    const all=getUsers(); if(all.some(x=>x.username===username || (registration && x.registration===registration))) return send(res,409,{error:'Login ou matrícula já cadastrados.'});
    const hp=hashPassword(password), user={id:crypto.randomUUID(),username,rankName,rank,warName,fullName:String(b.fullName||rankName).trim().toUpperCase(),roleLabel,registration,isAdmin:!!b.isAdmin,disabled:false,salt:hp.salt,passwordHash:hp.hash,createdAt:new Date().toISOString()};
    all.push(user); atomicJSON(USERS_FILE,all); return send(res,201,{user:publicUser(user)});
  }
  if(p==='/api/admin/carga/import' && req.method==='POST') {
    const admin=requireAdmin(req,res);if(!admin)return;
    const b=await readBody(req,5*1024*1024),rows=Array.isArray(b.rows)?b.rows:[];
    if(Number(b.revision)!==revision)return send(res,409,{error:'Os dados foram atualizados em outro computador. Reabra a planilha para conferir os códigos.'});
    if(!rows.length||rows.length>2000)return send(res,400,{error:'A planilha deve conter de 1 a 2.000 registros.'});
    const clean=v=>String(v??'').trim().toUpperCase();
    const categories=categoryMap(state.cargaCategorias||[],state.carga||[]);
    const newCategories=[];
    const codes=new Set((state.carga||[]).map(c=>clean(c.codigo)));
    const seen=new Set(),additions=[],errors=[];let ignored=0,rejected=0;
    for(let i=0;i<rows.length;i++){
      const r=rows[i]||{},row=Number.isSafeInteger(r.linha)&&r.linha>=2?r.linha:i+2;
      const codigo=clean(r.codigo),rawCategory=categoryName(r.categoria),descricao=clean(r.descricao),caracteristicas=clean(r.caracteristicas),unidade=clean(r.unidade)||'UNIDADE',quantity=String(r.quantidade??'').trim();
      let reason='';if(!codigo||!rawCategory||!descricao||!/^\d+$/.test(quantity)||!Number.isSafeInteger(Number(quantity)))reason='Dados obrigatórios ou quantidade inválida.';
      else if(rawCategory.length>60)reason='Nome de categoria acima de 60 caracteres.';
      else if(codigo.length>100||descricao.length>500||caracteristicas.length>1000||unidade.length>50)reason='Campo acima do limite.';
      if(reason){rejected++;errors.push({row,reason});continue;}
      if(codes.has(codigo)||seen.has(codigo)){ignored++;errors.push({row,reason:codes.has(codigo)?'Código existente preservado.':'Código repetido na planilha.'});continue;}
      seen.add(codigo);const qtd=Number(quantity);
      const key=categoryKey(rawCategory);if(!categories.has(key)){categories.set(key,rawCategory);newCategories.push(rawCategory);}
      const categoria=categories.get(key);
      additions.push({id:crypto.randomUUID(),codigo,categoria,descricao,caracteristicas,unidade,qtdPadrao:qtd,qtdAtual:qtd,status:'Pendente de conferência',justificativa:'',conferidoPor:'',conferidoEm:'',recebimentoPendente:false,conferidoTurno:false,alteradoTurno:false});
    }
    if(additions.length){
      createBackup('antes-importacao-excel-carga');
      const next=JSON.parse(JSON.stringify(state));next.carga=[...(next.carga||[]),...additions];
      next.cargaCategorias=[...categories.values()].filter(c=>!CARGA_CATEGORY_ORDER.includes(c)).sort((a,b)=>a.localeCompare(b,'pt-BR'));
      next.cargaHistorico=[...additions.map(c=>({id:crypto.randomUUID(),itemId:c.id,itemDescricao:c.descricao,infoAnterior:'ITEM NÃO CADASTRADO',infoAtualizada:'INCLUSÃO VIA EXCEL | QUANTIDADE: '+c.qtdPadrao,responsavel:admin.rankName,militarId:admin.id,dataHora:new Date().toLocaleString('pt-BR'),justificativa:'IMPORTAÇÃO ADMINISTRATIVA POR PLANILHA.'})),...(next.cargaHistorico||[])];
      next.auditoria=[auditEntry(admin,'III – MATERIAL E CARGA',`IMPORTAÇÃO EXCEL: ${additions.length} CADASTRADOS, ${ignored} IGNORADOS, ${rejected} REJEITADOS. NOVAS CATEGORIAS: ${newCategories.join(', ')||'NENHUMA'}.`),...(next.auditoria||[])];
      if(next.cargaControle?.conferencias){delete next.cargaControle.conferencias.recebimento;delete next.cargaControle.conferencias.passagem;}
      state=next;revision++;await saveStateFile();
    }
    return send(res,200,{ok:true,created:additions.length,ignored,rejected,errors,newCategories,revision});
  }
  if(p==='/api/users/import' && req.method==='POST') {
    const admin=requireAdmin(req,res); if(!admin)return;
    const b=await readBody(req,5*1024*1024), rows=Array.isArray(b.users)?b.users:[];
    if(!rows.length) return send(res,400,{error:'A planilha não contém registros.'});
    const all=getUsers(), seenLogin=new Set(), seenReg=new Set();
    let created=0,updated=0,ignored=0,rejected=0; const errors=[];
    for(let i=0;i<rows.length;i++){
      const r=rows[i]||{}, username=String(r.username||'').trim(), registration=String(r.registration||'').trim();
      const rank=String(r.rank||'').trim().toUpperCase(), warName=String(r.warName||'').trim().toUpperCase();
      const fullName=String(r.fullName||'').trim().toUpperCase(), password=String(r.password||'');
      if(!/^[A-Za-z0-9]{6,}$/.test(username)||!rank||!warName||!fullName){rejected++;errors.push({row:i+2,reason:'Login com no mínimo 6 caracteres (letras e/ou números), posto/graduação, nome completo e nome de guerra são obrigatórios.'});continue;}
      if(seenLogin.has(username)||(registration&&seenReg.has(registration))){ignored++;errors.push({row:i+2,reason:'Login ou matrícula repetidos na própria planilha.'});continue;}
      seenLogin.add(username); if(registration)seenReg.add(registration);
      const byLogin=all.find(x=>x.username===username), byReg=registration?all.find(x=>x.registration===registration):null;
      if(byLogin && byReg && byLogin.id!==byReg.id){ignored++;errors.push({row:i+2,reason:'Login e matrícula pertencem a cadastros diferentes.'});continue;}
      const existing=byLogin||byReg;
      if(password && password.length<6){rejected++;errors.push({row:i+2,reason:'Quando informada, a senha inicial deve ter pelo menos 6 caracteres.'});continue;}
      if(existing){
        if(byReg && !byLogin) existing.username=username;
        existing.rank=rank;existing.warName=warName;existing.fullName=fullName;existing.rankName=`${rank} ${warName}`.trim();
        existing.roleLabel=String(r.roleLabel||existing.roleLabel||'Militar autorizado');if(registration)existing.registration=registration;
        if(password){const hp=hashPassword(password);existing.salt=hp.salt;existing.passwordHash=hp.hash;}
        existing.disabled=false;existing.updatedAt=new Date().toISOString();updated++;
      } else {
        if(password.length<6){rejected++;errors.push({row:i+2,reason:'Senha inicial obrigatória para novo cadastro: mínimo de 6 caracteres.'});continue;}
        const hp=hashPassword(password);all.push({id:crypto.randomUUID(),username,rank,warName,fullName,rankName:`${rank} ${warName}`.trim(),roleLabel:String(r.roleLabel||'Militar autorizado'),registration,isAdmin:false,disabled:false,salt:hp.salt,passwordHash:hp.hash,createdAt:new Date().toISOString()});created++;
      }
    }
    atomicJSON(USERS_FILE,all);
    state.auditoria.unshift({id:'aud_'+Date.now(),dataHora:new Date().toLocaleString('pt-BR'),militar:admin.rankName,modulo:'Gerenciamento de Usuários',acao:`Importação Excel: ${created} cadastrados, ${updated} atualizados, ${ignored} ignorados, ${rejected} rejeitados.`});
    await saveStateFile(); return send(res,200,{ok:true,created,updated,ignored,rejected,errors});
  }
  if(p==='/api/admin/users/manage' && req.method==='POST') {
    const admin=requireAdmin(req,res); if(!admin)return;
    const b=await readBody(req,20000), all=getUsers(), user=all.find(x=>x.id===String(b.id||''));
    if(!user)return send(res,404,{error:'Usuário não encontrado.'});
    const action=String(b.action||'');
    if(action==='edit'){
      const rank=String(b.rank||'').trim().toUpperCase(),warName=String(b.warName||'').trim().toUpperCase(),fullName=String(b.fullName||'').trim().toUpperCase(),registration=String(b.registration||'').trim();
      if(!rank||!warName||!fullName)return send(res,400,{error:'Posto/graduação, nome completo e nome de guerra são obrigatórios.'});
      if(registration&&all.some(x=>x.id!==user.id&&x.registration===registration))return send(res,409,{error:'Matrícula já pertence a outro cadastro.'});
      user.rank=rank;user.warName=warName;user.fullName=fullName;user.rankName=`${rank} ${warName}`;user.registration=registration;user.updatedAt=new Date().toISOString();
    } else if(action==='status'){
      user.disabled=!!b.disabled;if(user.disabled)for(const [token,s] of sessions.entries())if(s.userId===user.id)sessions.delete(token);
    } else if(action==='reset-password'){
      const password=String(b.password||'');if(password.length<6)return send(res,400,{error:'A senha provisória deve ter pelo menos 6 caracteres.'});
      const hp=hashPassword(password);user.salt=hp.salt;user.passwordHash=hp.hash;user.passwordChangedAt=null;user.passwordResetAt=new Date().toISOString();
      for(const [token,s] of sessions.entries())if(s.userId===user.id)sessions.delete(token);
    } else return send(res,400,{error:'Operação administrativa inválida.'});
    atomicJSON(USERS_FILE,all);
    state.auditoria.unshift({id:'aud_'+Date.now(),dataHora:new Date().toLocaleString('pt-BR'),militar:admin.rankName,modulo:'Gerenciamento de Usuários',acao:`${action} executado para ${user.rankName} (${user.username}).`});
    await saveStateFile(); return send(res,200,{ok:true,user:publicUser(user)});
  }
  if(p==='/api/backup' && req.method==='POST') { const u=requireAdmin(req,res); if(!u)return; const result=createBackup('manual'); return send(res,200,{ok:true,...result}); }
  if(p==='/api/update-check' && req.method==='GET') { const u=requireAdmin(req,res);if(!u)return;return send(res,200,{available:false,currentVersion:APP_VERSION,message:'Atualizações são realizadas por uma nova implantação na Vercel.'}); }
  if(p==='/api/update-apply') { const u=requireAdmin(req,res);if(!u)return;return send(res,409,{error:'Use uma nova implantação na Vercel para atualizar.'}); }
  return send(res,404,{error:'Rota não encontrada.'});
}

// Não há credenciais padrão nem configuração inicial exposta via HTTP.
function hydrate(payload) {
  docs=payload.documents||{};
  pendingBackups=[];
  sessions.clear();failedLogins.clear();
  for(const [k,v] of payload.sessions||[])if(v?.lastSeen && Date.now()-v.lastSeen<=60000)sessions.set(k,v);
  for(const [k,v] of payload.failedLogins||[])if(v?.updatedAt && Date.now()-v.updatedAt<15*60*1000)failedLogins.set(k,v);
  const saved=docs.state;
  state=saved?.state||defaultState();
  revision=Number(saved?.revision)||0;
  if(!saved)docs.state={revision,state,updatedAt:new Date().toISOString()};
  if(!Array.isArray(docs.users))docs.users=[];
  if(!docs.drafts)docs.drafts={};
  if(!docs.users.length){
    const username=String(process.env.ADMIN_LOGIN||'').trim();
    const password=String(process.env.ADMIN_PASSWORD||'');
    const rankName=String(process.env.ADMIN_NAME||'ADMINISTRADOR GERAL').trim().toUpperCase();
    if(!/^[A-Za-z0-9]{6,}$/.test(username)||password.length<6)throw Object.assign(new Error('Variáveis iniciais ausentes ou inválidas.'),{code:'ADMIN_ENV_REQUIRED'});
    const hp=hashPassword(password);
    docs.users=[{id:crypto.randomUUID(),username,rankName,roleLabel:'Administrador Geral',registration:'',isAdmin:true,disabled:false,salt:hp.salt,passwordHash:hp.hash,createdAt:new Date().toISOString()}];
  }
  return payload;
}
let repository, queue=Promise.resolve();
function captureResponse(){
  return {status:200,headers:{},body:'',headersSent:false,ended:false,writeHead(code,headers){this.status=code;this.headers=headers;this.headersSent=true;},end(body){this.body=body??'';this.ended=true;}};
}
function userError(status,msg){return {status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'},body:JSON.stringify({error:msg})};}
function createHandler(repo){
  return async function handler(req,res){
    if(new URL(req.url,'http://localhost').pathname==='/api/cron/backup'){
      const secret=String(process.env.CRON_SECRET||'');
      const actual=String(req.headers.authorization||'');
      const expected='Bearer '+secret;
      if(!secret||req.method!=='GET'||!crypto.timingSafeEqual(crypto.createHash('sha256').update(actual).digest(),crypto.createHash('sha256').update(expected).digest())){
        return send(res,401,{error:'Acesso restrito ao agendamento autorizado.'});
      }
    }
    // O código legado usa algumas variáveis de módulo. Todas as transações
    // do processo são serializadas (e o banco bloqueia a linha entre instâncias).
    const task=queue.then(async()=>{
      try{
        return await repo.transact(async payload=>{
          hydrate(payload);
          const captured=captureResponse();
          await route(req,captured);
          if(!captured.ended)throw new Error('Resposta incompleta.');
          if(captured.status>=500)throw new Error('Operação não concluída.');
          if(Buffer.byteLength(captured.body)>4*1024*1024)throw Object.assign(new Error('Resposta excede o limite de dados da Vercel. Nenhuma nova gravação foi confirmada.'),{status:413});
          // Backups no primeiro acesso de cada dia, além do botão manual.
          // Nenhuma promessa falsa de execução em dias sem tráfego.
          const nowDay=todayISO();
          if(payload.lastBackupDay!==nowDay){
            createBackup('automatico-diario');payload.lastBackupDay=nowDay;
          }
          return {payload:{...payload,documents:docs,sessions:[...sessions],failedLogins:[...failedLogins]},backups:pendingBackups,response:captured};
        });
      }catch(e){
        if(e.status===400||e.status===413)return userError(e.status,e.message);
        if(e.code==='DATABASE_URL_REQUIRED')return userError(503,'Configure DATABASE_URL nas variáveis de ambiente.');
        if(e.code==='ADMIN_ENV_REQUIRED')return userError(503,'Configure ADMIN_LOGIN e ADMIN_PASSWORD nas variáveis de ambiente.');
        console.error('Falha de operação:',e.code||e.name||'erro');
        return userError(503,'Servidor indisponível. Verifique a configuração do banco e tente novamente. Nenhuma gravação foi confirmada.');
      }
    });
    queue=task.then(()=>{},()=>{});
    const result=await task;
    res.writeHead(result.status,result.headers);res.end(result.body);
  };
}
function handle(req,res){
  if(!repository)repository=createRepository();
  return defaultHandler(req,res);
}
const defaultHandler=createHandler({transact:(cb)=>repository.transact(cb)});
function serveLocal(req,res){
  const p=new URL(req.url,'http://localhost').pathname;
  if(p.startsWith('/api/')||p==='/health'||p==='/primeiro-acesso')return handle(req,res);
  if(req.method!=='GET'&&req.method!=='HEAD')return send(res,405,'Método inválido.');
  let file;
  try{file=path.resolve(PUBLIC,p==='/'?'index.html':decodeURIComponent(p.slice(1)));}catch{return send(res,400,'Caminho inválido.');}
  if(!file.startsWith(PUBLIC+path.sep)||!fs.existsSync(file)||!fs.statSync(file).isFile())return send(res,404,'Arquivo não encontrado.');
  const types={'.html':'text/html; charset=utf-8','.json':'application/json; charset=utf-8','.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'};
  res.writeHead(200,{'Content-Type':types[path.extname(file)]||'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
  if(req.method==='HEAD')return res.end();fs.createReadStream(file).pipe(res);
}
if(require.main===module){
  // Node 22 reconhece --env-file; sem configuração o backend falha fechado.
  http.createServer((req,res)=>Promise.resolve(serveLocal(req,res)).catch(()=>{if(!res.headersSent)send(res,500,{error:'Erro interno.'});else res.end();})).listen(PORT,'0.0.0.0',()=>console.log('Parte Diária Digital - http://localhost:'+PORT));
}
module.exports={handle,createHandler};
