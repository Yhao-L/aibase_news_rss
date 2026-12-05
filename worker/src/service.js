import {complete,generateDigest,validateChat,chatMessages,dateKey,EMPTY_DIGEST,ServiceError} from './core.js';
import {sendCard} from './feishu.js';
import {readNewsFeeds} from './wechat-feeds.js';
import {decisionCache} from './article-cache.js';
import {rulesFingerprint} from './screening.js';

export class NewsService {
  constructor(storage,env,template,fetcher=fetch,clock=Date.now) {
    Object.assign(this,{storage,env,template,fetcher,clock});
  }
  async feed(requireCurrentDay=false) {
    const now=this.clock();
    // Daily generation must recheck collection success, never reuse the chat feed cache.
    if(requireCurrentDay)return readNewsFeeds(this.env,this.fetcher,now,{requireCurrentDay:true});
    if(!this.feedCache || now-this.feedCache.at>300000) this.feedCache={data:await readNewsFeeds(this.env,this.fetcher,now),at:now};
    return this.feedCache.data;
  }
  async digest() {
    if(this.digestPending) return this.digestPending;
    this.digestPending=this.makeDigest();
    try{return await this.digestPending;}finally{this.digestPending=null;}
  }
  async makeDigest() {
    const now=this.clock(), date=dateKey(now);
    const saved=await this.storage.get('digest');
    const sourceSet=this.env.WECHAT_RSS_ENABLED==='true'?'aibase24-wechat5-72-v1':'aibase';
    const rules=await rulesFingerprint(this.template);
    const savedSourceTime=Date.parse(saved?.sourceBuiltAt);
    if(saved?.date===date && saved.rules===rules && !saved.partial && (saved.sourceSet||'aibase')===sourceSet && Number.isFinite(savedSourceTime) && dateKey(savedSourceTime)===date)return saved;
    let generated={markdown:EMPTY_DIGEST,diagnostics:{format:'json-v1',inputCount:0,selectedIds:[],skipped:[],filtered:[],warnings:[],missingIds:[]}};
    let feed;
    try {
      feed=await this.feed(true);
      if(feed.articles.length)generated=await generateDigest(this.env,this.template,feed.articles,now,this.fetcher,{
        cache:decisionCache(this.env)||{get:key=>this.storage.get(`article:${key}`),put:(key,value)=>this.storage.put(`article:${key}`,value)},
        onProgress:diagnostics=>this.storage.put('digestGeneration',{at:new Date(this.clock()).toISOString(),status:'processing',sources:feed.sources||null,diagnostics})
      });
    } catch(error) {
      await this.storage.put('digestGeneration',{at:new Date(this.clock()).toISOString(),status:'failed',message:error.message,sources:error.sources||feed?.sources||null,diagnostics:error.diagnostics||null,rawOutput:error.rawOutput||null});
      throw error;
    }
    const {markdown,diagnostics,rawOutput}=generated;
    // Detailed model output is private: public digest responses only contain the assembled news.
    await this.storage.put('digestGeneration',{at:new Date(this.clock()).toISOString(),status:'assembled',sources:feed.sources||null,diagnostics,rawOutput:rawOutput||null});
    console.log('digest_assembled',{inputCount:feed.articles.length,selectedCount:diagnostics.selectedIds.length,skippedCount:diagnostics.skipped.length,missingCount:diagnostics.missingIds.length});
    const result={date,markdown,generatedAt:new Date(now).toISOString(),sourceBuiltAt:feed.builtAt,sourceSet,rules,partial:Boolean(diagnostics.missingIds.length),articleCount:feed.articles.length,selectedCount:diagnostics.selectedIds.length};
    await this.storage.put('digest',result);
    return result;
  }
  async charge(ip) {
    const now=this.clock();
    await this.storage.transaction(async tx=>{
      const key=`rate:${ip}`, previous=await tx.get(key);
      const rate=previous && now-previous.start<3600000?previous:{start:now,count:0};
      const total=await tx.get('chatCount')||0;
      if(rate.count>=10 || total>=Number(this.env.DAILY_CHAT_LIMIT||200))throw new ServiceError('请求较多，请稍后再试',429);
      await tx.put(key,{...rate,count:rate.count+1}); await tx.put('chatCount',total+1);
    });
  }
  async chat(body,ip) {
    const {message,history}=validateChat(body);
    await this.charge(ip);
    if (/^(?:请|帮我|给我)?(?:生成|查看|看看|总结|推送)?(?:一下)?(?:今天|今日|每日)(?:有什么|有哪些|的)?(?:重要)?(?:AI|ai)?(?:新闻|资讯|日报)[？?！!。\s]*$/.test(message)) {
      const digest=await this.digest(); return {content:digest.markdown,date:digest.date};
    }
    const feed=await this.feed();
    return {content:await complete(this.env,chatMessages(history,message,feed,this.clock()),this.fetcher)};
  }
  async send() {
    if(this.sendPending) return this.sendPending;
    this.sendPending=this.deliver();
    try{return await this.sendPending;}finally{this.sendPending=null;}
  }
  async sendUpdate() {
    if(this.updatePending)return this.updatePending;
    this.updatePending=this.deliverUpdate();
    try{return await this.updatePending;}finally{this.updatePending=null;}
  }
  async deliverUpdate() {
    // Explicit admin-only supplement: never clear or bypass the daily receipt.
    // A stable policy/source key makes retries safe even if a partial digest improves.
    const key=`delivery-update:${await rulesFingerprint(this.template)}:${this.env.WECHAT_RSS_ENABLED==='true'?'mixed':'aibase'}`;
    const prior=await this.storage.get(key);
    if(prior?.status==='sent')return prior;
    if(prior && ['sending','unknown'].includes(prior.status))throw new ServiceError('补充版上次发送结果待确认，请先核对飞书群，避免重复推送',409);
    if(!this.env.FEISHU_WEBHOOK)throw new ServiceError('尚未配置飞书 webhook',503);
    const digest=await this.digest();
    const attempt={date:digest.date,variant:'AI产品经理补充版',rules:digest.rules,status:'sending',attemptedAt:new Date(this.clock()).toISOString(),selectedCount:digest.selectedCount};
    const save=async value=>{await this.storage.put(key,value);await this.storage.put('lastUpdateDelivery',value);};
    await save(attempt);
    try{
      const markdown=digest.markdown.replace(/^##[^\n]*/,`## **每日AI资讯｜AI产品经理补充版｜${digest.date}**`);
      await sendCard(this.env,markdown,this.fetcher);
      const result={...attempt,status:'sent'};await save(result);return result;
    }catch{
      await save({...attempt,status:'unknown'});
      throw new ServiceError('补充版飞书发送未确认，请核对群消息和后台状态');
    }
  }
  async deliver() {
    const prior=await this.storage.get('delivery');
    if(prior?.status==='sent')return prior;
    // A prior in-flight attempt may have reached Feishu before this process stopped.
    if(prior && ['sending','unknown'].includes(prior.status))throw new ServiceError('上次发送结果待确认，请先核对飞书群，避免重复推送',409);
    if(!this.env.FEISHU_WEBHOOK)throw new ServiceError('尚未配置飞书 webhook',503);
    const digest=await this.digest();
    const attempt={date:digest.date,status:'sending',attemptedAt:new Date(this.clock()).toISOString()};
    await this.storage.put('delivery',attempt);
    try {
      // Fix the daily title even when reusing a digest cached by an older release.
      const markdown=digest.markdown.replace(/^##[^\n]*/,'## **每日AI资讯**');
      await sendCard(this.env,markdown,this.fetcher);
      const result={...attempt,status:'sent'};await this.storage.put('delivery',result);return result;
    } catch {
      await this.storage.put('delivery',{...attempt,status:'unknown'});
      throw new ServiceError('飞书发送未确认，请核对群消息和后台状态');
    }
  }
}

export const json=(body,status=200)=>Response.json(body,{status});
export function errorResponse(error) {return json({message:error instanceof ServiceError?error.message:'服务暂时不可用，请稍后重试'},error.status||500);}
export async function route(request,env,now=Date.now()) {
  const url=new URL(request.url), origin=request.headers.get('Origin');
  const allowed=(env.ALLOWED_ORIGINS||'').split(',').map(s=>s.trim());
  const headers={'Vary':'Origin','Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, Authorization'};
  if(origin && allowed.includes(origin))headers['Access-Control-Allow-Origin']=origin;
  const reply=response=>{const h=new Headers(response.headers);for(const [k,v]of Object.entries(headers))h.set(k,v);return new Response(response.body,{status:response.status,headers:h});};
  if(origin && !allowed.includes(origin))return reply(json({message:'来源不允许'},403));
  if(request.method==='OPTIONS')return reply(new Response(null,{status:204}));
  if(url.pathname==='/health' && request.method==='GET')return reply(json({ok:true,modelConfigured:Boolean(env.DEEPSEEK_API_KEY),deliveryConfigured:Boolean(env.FEISHU_WEBHOOK),collectionConfigured:Boolean(env.FEEDS),rssSource:env.FEEDS && env.RSS_SOURCE!=='legacy'?'cloudflare':'external'}));
  const admin=url.pathname.startsWith('/api/admin/');
  if(admin && (!env.ADMIN_TOKEN || request.headers.get('Authorization')!==`Bearer ${env.ADMIN_TOKEN}`))return reply(json({message:'未授权'},401));
  const collectorRoutes={'GET /feed.xml':'/feed','POST /api/admin/collect':'/collect','GET /api/admin/collection-status':'/status'};
  const collectorPath=collectorRoutes[`${request.method} ${url.pathname}`];
  if(collectorPath) {
    if(!env.FEEDS)return reply(json({message:'采集服务尚未配置'},503));
    try{return reply(await env.FEEDS.get(env.FEEDS.idFromName('aibase')).fetch(`https://internal${collectorPath}`,{method:request.method}));}
    catch{return reply(json({message:'采集服务暂时不可用'},503));}
  }
  const routes={'POST /api/chat':'/chat','GET /api/digests/today':'/digest','POST /api/admin/preview':'/preview','POST /api/admin/send':'/send','POST /api/admin/send-update':'/send-update','GET /api/admin/status':'/status'};
  const path=routes[`${request.method} ${url.pathname}`];
  if(!path)return reply(json({message:'接口不存在'},404));
  try {
    let body='';
    if(request.method==='POST') {
      const reader=request.body?.getReader();let size=0;const decoder=new TextDecoder();
      if(reader)while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>40000){await reader.cancel();throw new ServiceError('请求内容过长',413);}body+=decoder.decode(value,{stream:true});} body+=decoder.decode();
    }
    const stub=env.NEWS.get(env.NEWS.idFromName(dateKey(now)));
    const response=await stub.fetch(new Request(`https://internal${path}`,{method:request.method,headers:{'Content-Type':'application/json','X-Client-IP':request.headers.get('CF-Connecting-IP')||'local'},...(request.method==='POST'?{body:body||'{}'}:{})}));
    return reply(response);
  }catch(error){return reply(errorResponse(error));}
}
