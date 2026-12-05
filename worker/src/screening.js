import {assembleDigest,sourceId} from './digest.js';
import {CACHE_TTL_MS} from './article-cache.js';

export const SCREENING_VERSION='independent-v2-product';
const normalizedBody=article=>article.content.normalize('NFKC').replace(/\s+/gu,' ').trim();
export async function fingerprint(value){
  const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('');
}
export const rulesFingerprint=template=>fingerprint([SCREENING_VERSION,'deepseek-flash',template]);

function validateDecision(raw,article){
  const parsed=JSON.parse(raw);
  if(!Array.isArray(parsed?.items) || parsed.items.length!==1 || parsed.items[0]?.id!==sourceId(article))throw new Error('单篇 JSON 必须且只能包含当前新闻 ID');
  const item=parsed.items[0];
  // Independently generated free-text event IDs are not reliable cross-call keys.
  delete item.event_id;
  if(item.eligible){
    const limits={novelty:3,impact:3,evidence:2,utility:2};
    if(!item.ratings || Object.entries(limits).some(([key,max])=>typeof item.ratings[key]!=='number' || !Number.isFinite(item.ratings[key]) || item.ratings[key]<0 || item.ratings[key]>max || !Number.isInteger(item.ratings[key]*2)))throw new Error('评分维度缺失或超出固定范围');
    item.score=Math.round(Object.keys(limits).reduce((sum,key)=>sum+item.ratings[key],0)*10)/10;
  }
  // Reuse production validation, including soft summary limits and source checks.
  const result=assembleDigest(JSON.stringify({items:[item]}),[article]);
  if(result.diagnostics.skipped.length || result.diagnostics.missingIds.length)throw new Error('单篇字段校验失败');
  return item;
}

export async function screenArticles({articles,now,template,call,cache,concurrency=3,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),onProgress}){
  const rules=await rulesFingerprint(template),results=new Array(articles.length),rawOutputs=new Array(articles.length);
  const stats={strategy:SCREENING_VERSION,modelCalls:0,cacheHits:0,retries:0,items:[],cacheWarnings:[]};
  // Drop exact duplicate full bodies before paid calls. Differing reports of an event
  // remain independent and are conservatively deduplicated during assembly.
  const bodies=new Map(),jobs=[];
  for(let i=0;i<articles.length;i++){
    const article=articles[i],id=sourceId(article);
    if(!id || !Number.isFinite(article.published) || article.published>now || article.published<now-(article.windowHours||24)*3600000){
      stats.items.push({id,status:'out_of_window'});continue;
    }
    const body=await fingerprint(normalizedBody(article));
    if(bodies.has(body)){jobs.push({i,duplicateOf:bodies.get(body)});continue;}
    bodies.set(body,i);jobs.push({i});
  }
  let next=0,providerUnavailable=false;
  const deadline=Date.now()+10*60000;
  async function worker(){
    while(next<jobs.length){
      const job=jobs[next++];if(job.duplicateOf!==undefined)continue;
      const {i}=job,article=articles[i],id=sourceId(article);
      const key=await fingerprint([rules,id,article.title,article.published,article.sourceName||'AIbase',article.windowHours||24,article.content]);
      const record={id,status:'processing',attempts:0,cacheHit:false};stats.items.push(record);
      try{
        const saved=await cache?.get(key);
        if(saved?.expiresAt>now){results[i]=validateDecision(JSON.stringify({items:[saved.item]}),article);record.cacheHit=true;stats.cacheHits++;}
      }catch{stats.cacheWarnings.push({id,operation:'read'});}
      if(!results[i] && (providerUnavailable || Date.now()>deadline))record.error='模型配置不可用或本次处理已到时间上限，等待下次恢复';
      if(!results[i] && !providerUnavailable && Date.now()<=deadline)for(let attempt=0;attempt<2;attempt++){
        record.attempts++;stats.modelCalls++;
        try{
          const raw=await call(article,key);rawOutputs[i]=raw;
          results[i]=validateDecision(raw,article);
          break;
        }catch(error){
          record.error=error.message;
          if(error.retryable===false){if(error.fatal)providerUnavailable=true;break;}
          if(attempt===1)break;
          stats.retries++;await sleep(500);
        }
      }
      if(results[i]){
        record.status=results[i].eligible?'evaluated':'excluded';delete record.error;
        if(!record.cacheHit)try{await cache?.put(key,{item:results[i],expiresAt:now+CACHE_TTL_MS});}catch{stats.cacheWarnings.push({id,operation:'write'});}
      }else {record.status='failed';record.rawOutput=rawOutputs[i]??null;}
      // Successful decisions are already durable; progress also survives interruption.
      await onProgress?.(structuredClone(stats));
    }
  }
  await Promise.all(Array.from({length:Math.max(1,Math.min(3,Math.floor(concurrency)||3,jobs.length))},worker));
  for(const {i,duplicateOf} of jobs){
    if(duplicateOf===undefined)continue;
    const id=sourceId(articles[i]),original=results[duplicateOf];
    if(original)results[i]={...original,id};
    stats.items.push({id,status:original?'duplicate':'failed',duplicateOf:sourceId(articles[duplicateOf]),attempts:0});
  }
  const active=articles.filter(a=>Number.isFinite(a.published) && a.published<=now && a.published>=now-(a.windowHours||24)*3600000);
  const rawOutput=JSON.stringify({items:results.filter(Boolean)});
  try{
    const assembled=assembleDigest(rawOutput,active);
    return {...assembled,rawOutput,diagnostics:{...assembled.diagnostics,...stats}};
  }catch(error){
    error.diagnostics={...error.diagnostics,...stats};
    // Private diagnostics preserve failed responses without polluting public content.
    error.rawOutput=JSON.stringify(rawOutputs.filter(v=>v!==undefined));
    throw error;
  }
}
