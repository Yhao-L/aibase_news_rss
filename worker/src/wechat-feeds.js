import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {Parser} from 'htmlparser2';
import {canonicalArticleLink,sourceId} from './article-identity.js';
import {ServiceError,readFeed} from './core.js';

export const WECHAT_SOURCES=Object.freeze([
  {id:'wechat-machine-heart',name:'机器之心',feed:'51e92aad2728acdd1fda7314be32b16639353001'},
  {id:'wechat-qbit',name:'量子位',feed:'7131b577c61365cb47e81000738c10d872685908'},
  {id:'wechat-ai-era',name:'新智元',feed:'ede30346413ea70dbef5d485ea5cbb95cca446e7'},
  {id:'wechat-paperweekly',name:'PaperWeekly',feed:'3be891c2f4e526629ab055a297cc2cd6c1f0a563'},
  {id:'wechat-xixiaoyao',name:'夕小瑶科技说',feed:'a1cd365aa14ed7d64cabfc8aa086da40ecaba34d'},
].map(s=>Object.freeze({...s,url:`https://wechat2rss.xlab.app/feed/${s.feed}.xml`})));
const MAX_XML_BYTES=8_000_000;
export const WECHAT_WINDOW_HOURS=72;
// Flash currently supports 1M context tokens. This character guard is a
// conservative application budget, not a tokenizer or a truncation policy.
export const MAX_MIXED_INPUT_CHARS=500_000;
const blocks=new Set(['p','div','section','article','h1','h2','h3','h4','h5','h6','li','ul','ol','blockquote','pre','table','tr','br','hr']);
const hidden=new Set(['script','style','noscript','template','svg']);

export function htmlToText(html) {
  const parts=[];let hiddenDepth=0;
  const parser=new Parser({
    onopentag(name){if(hidden.has(name))hiddenDepth++;if(!hiddenDepth && blocks.has(name))parts.push('\n');},
    ontext(text){if(!hiddenDepth)parts.push(text);},
    onclosetag(name){if(hidden.has(name))hiddenDepth--;if(!hiddenDepth && blocks.has(name) && name!=='br' && name!=='hr')parts.push('\n');},
  },{decodeEntities:true});
  parser.end(String(html));
  return parts.join('').replace(/\r/g,'').replace(/[\t \u00a0]+/g,' ').replace(/ *\n */g,'\n').replace(/\n{3,}/g,'\n\n').trim();
}

export function parseWechatFeed(xml,source,now=Date.now()) {
  if(typeof xml!=='string' || new TextEncoder().encode(xml).length>MAX_XML_BYTES || /<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml)!==true)throw new ServiceError('公众号 RSS 格式异常');
  const channel=new XMLParser({ignoreAttributes:true,parseTagValue:false}).parse(xml)?.rss?.channel;
  if(!channel || typeof channel.title!=='string')throw new ServiceError('公众号 RSS 缺少频道');
  const items=channel.item?(Array.isArray(channel.item)?channel.item:[channel.item]):[];
  const status={id:source.id,name:source.name,status:'ok',fetchedAt:new Date(now).toISOString(),windowHours:WECHAT_WINDOW_HOURS,feedTitle:channel.title,upstreamBuiltAt:channel.lastBuildDate||null,total:items.length,inWindow:0,accepted:0,expired:0,future:0,duplicates:0,invalid:[],latestPublishedAt:null};
  const seen=new Set(),articles=[];let latest=-Infinity;
  items.forEach((item,index)=>{
    const published=Date.parse(item.pubDate);
    if(!Number.isFinite(published)){status.invalid.push({index,reason:'发布时间无效'});return;}
    if(published>now){status.future++;return;}
    latest=Math.max(latest,published);
    if(published<now-WECHAT_WINDOW_HOURS*3600000){status.expired++;return;}
    status.inWindow++;
    const title=typeof item.title==='string'?htmlToText(item.title):'';
    const link=canonicalArticleLink(item.link);
    // A teaser must never silently replace a failed or missing full article.
    const raw=item['content:encoded'];
    const content=typeof raw==='string'?htmlToText(raw):'';
    if(!title || !link?.startsWith('https://mp.weixin.qq.com/') || !content){status.invalid.push({index,reason:'标题、微信链接或全文无效'});return;}
    const article={title,link,published,content,source:source.id,sourceName:source.name,windowHours:WECHAT_WINDOW_HOURS};
    const id=sourceId(article);if(seen.has(id)){status.duplicates++;return;}seen.add(id);articles.push(article);
  });
  status.latestPublishedAt=Number.isFinite(latest)?new Date(latest).toISOString():null;
  status.accepted=articles.length;status.contentCharacters=articles.reduce((sum,a)=>sum+a.content.length,0);if(status.invalid.length || status.future)status.status='partial';
  return {articles,status};
}

async function boundedText(response) {
  if(Number(response.headers.get('Content-Length'))>MAX_XML_BYTES){await response.body?.cancel();throw new ServiceError('公众号 RSS 超过读取上限');}
  const reader=response.body?.getReader();if(!reader)return '';
  const decoder=new TextDecoder();let total=0,text='';
  try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>MAX_XML_BYTES){await reader.cancel();throw new ServiceError('公众号 RSS 超过读取上限');}text+=decoder.decode(value,{stream:true});}}finally{reader.releaseLock();}
  return text+decoder.decode();
}
export async function fetchWechatFeed(source,fetcher=fetch,now=Date.now()) {
  for(let attempt=0;attempt<2;attempt++){
    let xml;
    try{
      const response=await fetcher(source.url,{signal:AbortSignal.timeout(15000),headers:{Accept:'application/rss+xml, application/xml, text/xml'}});
      if(!response.ok){await response.body?.cancel();if(attempt===0 && (response.status===429 || response.status>=500))continue;throw new ServiceError(`公众号 RSS 返回 ${response.status}`);}
      xml=await boundedText(response);
    }catch(error){if(attempt===0 && !(error instanceof ServiceError))continue;throw error;}
    return parseWechatFeed(xml,source,now);
  }
}

export async function readNewsFeeds(env,fetcher=fetch,now=Date.now(),options={}) {
  if(env.WECHAT_RSS_ENABLED!=='true')return readFeed(env,fetcher,now,options);
  // Per-source collection failures do not discard other sources' valid articles.
  const tasks=[async()=>{
    const feed=await readFeed(env,fetcher,now,options);
    return {articles:feed.articles.map(a=>({...a,source:'aibase',sourceName:'AIbase',windowHours:24})),status:{id:'aibase',name:'AIbase',status:'ok',windowHours:24,fetchedAt:new Date(now).toISOString(),upstreamBuiltAt:feed.builtAt,accepted:feed.articles.length}};
  },...WECHAT_SOURCES.map(source=>()=>fetchWechatFeed(source,fetcher,now))];
  const definitions=[{id:'aibase',name:'AIbase'},...WECHAT_SOURCES];
  const results=[];
  // Keep network concurrency modest even when a provider is slow.
  for(let i=0;i<tasks.length;i+=3)results.push(...await Promise.allSettled(tasks.slice(i,i+3).map(task=>task())));
  const sources=[],articles=[],seen=new Set();
  results.forEach((result,i)=>{
    if(result.status==='rejected'){sources.push({id:definitions[i].id,name:definitions[i].name,status:'failed',fetchedAt:new Date(now).toISOString(),accepted:0,message:result.reason instanceof ServiceError?result.reason.message:'RSS 连接失败或超时'});return;}
    sources.push(result.value.status);
    for(const article of result.value.articles){const id=sourceId(article);if(!seen.has(id)){seen.add(id);articles.push(article);}}
  });
  const fail=message=>{const error=new ServiceError(message,503);error.sources=sources;throw error;};
  if(sources.every(s=>s.status==='failed'))fail('全部新闻源读取失败，暂停生成日报');
  if(!articles.length && sources.some(s=>s.status!=='ok'))fail('没有可用新闻且部分来源异常，不能判断为今日无新闻');
  articles.sort((a,b)=>b.published-a.published);
  if(JSON.stringify(articles).length>MAX_MIXED_INPUT_CHARS)fail('合并后的新闻全文超过单批上限，需要分批处理；未截断正文');
  return {articles,builtAt:new Date(now).toISOString(),sources};
}
