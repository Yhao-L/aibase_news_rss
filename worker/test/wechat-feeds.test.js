import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {WECHAT_SOURCES,htmlToText,parseWechatFeed,fetchWechatFeed,readNewsFeeds} from '../src/wechat-feeds.js';
import {sourceId,canonicalArticleLink} from '../src/article-identity.js';
import {assembleDigest} from '../src/digest.js';
import {NewsService} from '../src/service.js';
const now=Date.parse('2026-12-04T04:00:00Z');
const wx='https://mp.weixin.qq.com/s?__biz=MzA3MzI4MjgzMw==&mid=2651077612&idx=3&sn=4e3b81178829945a7926e4b7be587db7';
const xml=(items)=>`<rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>公众号</title>${items}</channel></rss>`;
const row=({link=wx,title='模型发布',published=now-1000,content='<p>完整正文</p>',description='摘要'}={})=>`<item><title>${title}</title><link><![CDATA[${link}]]></link><pubDate>${new Date(published).toUTCString()}</pubDate><description>${description}</description>${content===null?'':`<content:encoded><![CDATA[${content}]]></content:encoded>`}</item>`;
const aibase=`<rss><channel><lastBuildDate>${new Date(now).toUTCString()}</lastBuildDate><item><title>模型研究</title><link>https://news.aibase.com/zh/news/123</link><pubDate>${new Date(now-1000).toUTCString()}</pubDate><content:encoded>AIbase全文</content:encoded></item></channel></rss>`;
const env={WECHAT_RSS_ENABLED:'true',RSS_URL:'https://rss.test/feed',DEEPSEEK_API_KEY:'test'};
test('HTML extraction keeps full paragraphs, decodes entities and omits scripts and styles',()=>{
 const long='正文段落'.repeat(10000);
 const result=htmlToText(`<p>甲 &amp; 乙&nbsp;<b>丙</b></p><script>ignore()</script><style>ignore</style><div>${long}<br>结尾</div>`);
 assert.equal(result,`甲 & 乙 丙\n\n${long}\n结尾`);assert.ok(!result.includes('ignore'));
});
test('wechat feed accepts absent build date, preserves full text and filters by article time',()=>{
 const content='全文'.repeat(5000);
 const result=parseWechatFeed(xml(row({content:`<p>${content}</p>`})+row({link:wx+'&scene=1'})+row({published:now-72*3600000-1000})+row({published:now+1000})),WECHAT_SOURCES[0],now);
 assert.equal(result.articles.length,1);assert.equal(result.articles[0].content,content);assert.equal(result.articles[0].sourceName,'机器之心');
 assert.equal(result.status.expired,1);assert.equal(result.status.future,1);assert.equal(result.status.duplicates,1);assert.equal(result.status.upstreamBuiltAt,null);
});
test('missing full text is reported rather than replaced with a teaser',()=>{
 const result=parseWechatFeed(xml(row({content:null})+row({link:'https://evil.test/news',content:'text'})),WECHAT_SOURCES[0],now);
 assert.equal(result.articles.length,0);assert.equal(result.status.invalid.length,2);assert.equal(result.status.status,'partial');
 for(const bad of ['<html>error</html>','<!DOCTYPE rss [<!ENTITY x "bad">]><rss/>'])assert.throws(()=>parseWechatFeed(bad,WECHAT_SOURCES[0],now));
});
test('source identity distinguishes hosts and strips tracking without losing the original article',()=>{
 const article={link:wx};assert.equal(sourceId(article),sourceId({link:wx+'&scene=21#wechat_redirect'}));
 assert.notEqual(sourceId(article),sourceId({link:wx.replace('idx=3','idx=2')}));
 assert.equal(sourceId({link:'https://news.aibase.com/zh/news/123'}),'123');
 assert.equal(sourceId({link:'https://mp.weixin.qq.com/s/123'}),'wx:short:123');
 for(const bad of ['javascript:alert(1)','https://mp.weixin.qq.com.evil.test/s/id','https://user@mp.weixin.qq.com/s/id','https://mp.weixin.qq.com/s/id)bad','https://mp.weixin.qq.com/s?mid=1'])assert.equal(canonicalArticleLink(bad),null);
});
test('one six-source input keeps every available article and deduplicates tracking URLs',async()=>{
 const fetcher=async url=>new Response(url===env.RSS_URL?aibase:xml(row({link:wx.replace('idx=3',`idx=${WECHAT_SOURCES.findIndex(s=>s.url===url)+1}`)})));
 const feed=await readNewsFeeds(env,fetcher,now,{requireCurrentDay:true});assert.equal(feed.sources.length,6);assert.equal(feed.articles.length,6);
 assert.equal(new Set(feed.articles.map(sourceId)).size,6);assert.ok(feed.sources.every(s=>s.status==='ok'));
 const duplicate=await readNewsFeeds(env,async url=>new Response(url===env.RSS_URL?aibase:xml(row())),now);assert.equal(duplicate.articles.length,2);
});
test('a failing source does not discard working sources; stale AIbase is not reused',async()=>{
 const old=aibase.replace(new Date(now).toUTCString(),new Date(now-86400000).toUTCString());
 const feed=await readNewsFeeds(env,async url=>url===env.RSS_URL?new Response(old):url===WECHAT_SOURCES[0].url?new Response('down',{status:503}):new Response(xml(row())),now,{requireCurrentDay:true});
 assert.equal(feed.sources.filter(s=>s.status==='failed').length,2);assert.equal(feed.articles.length,1);assert.ok(feed.articles.every(a=>a.source!=='aibase'));
});
test('a failed source plus empty others cannot be mistaken for no news',async()=>{
 await assert.rejects(readNewsFeeds(env,async url=>url===env.RSS_URL?new Response('down',{status:503}):new Response(xml(row({published:now-73*3600000}))),now),error=>error.sources.length===6 && /不能判断/.test(error.message));
 await assert.rejects(readNewsFeeds(env,async()=>new Response('down',{status:503}),now),/全部新闻源/);
});
test('valid old feeds mean no recent articles, not failed collection',()=>{
 const result=parseWechatFeed(xml(row({published:now-73*3600000})),WECHAT_SOURCES[0],now);
 assert.equal(result.status.status,'ok');assert.equal(result.status.expired,1);assert.equal(result.articles.length,0);
});
test('WeChat 72-hour boundary is inclusive and retains the original publication time',()=>{
 const published=now-72*3600000;
 const result=parseWechatFeed(xml(row({published})+row({published:published-1000,link:wx.replace('idx=3','idx=4')})),WECHAT_SOURCES[0],now);
 assert.equal(result.articles.length,1);assert.equal(result.articles[0].published,published);assert.equal(result.articles[0].windowHours,72);
 const article=result.articles[0];const rendered=assembleDigest(JSON.stringify({items:[{id:sourceId(article),eligible:true,score:9,summary:'研究进展',event_id:'事件'}]}),[article]);
 assert.ok(rendered.markdown.includes('2026-12-01 12:00 北京时间'));
});
test('AIbase stays within 24 hours while WeChat admits a 48-hour-old article',async()=>{
 const previous=now-48*3600000;
 const oldArticle=aibase.replace(new Date(now-1000).toUTCString(),new Date(previous).toUTCString());
 const result=await readNewsFeeds(env,async url=>new Response(url===env.RSS_URL?oldArticle:xml(row({published:previous}))),now,{requireCurrentDay:true});
 assert.equal(result.sources[0].accepted,0);assert.equal(result.articles.length,1);assert.equal(result.articles[0].published,previous);
});
test('temporary feed failure retries once and oversized payload is bounded',async()=>{
 let count=0;const result=await fetchWechatFeed(WECHAT_SOURCES[0],async()=>++count===1?new Response('down',{status:503}):new Response(xml(row())),now);assert.equal(count,2);assert.equal(result.articles.length,1);
 await assert.rejects(fetchWechatFeed(WECHAT_SOURCES[0],async()=>new Response('too large',{headers:{'Content-Length':'9000000'}}),now),/上限/);
});
test('whole-input size guard never silently truncates long WeChat articles',async()=>{
 await assert.rejects(readNewsFeeds(env,async url=>new Response(url===env.RSS_URL?aibase:xml(row({content:'全文'.repeat(260000)}))),now),/未截断/);
});
test('cross-source duplicate events keep one original article link and source',()=>{
 const articles=[{link:'https://news.aibase.com/zh/news/123',title:'模型发布',sourceName:'AIbase'},parseWechatFeed(xml(row()),WECHAT_SOURCES[0],now).articles[0]];
 const result=assembleDigest(JSON.stringify({items:articles.map((a,i)=>({id:sourceId(a),eligible:true,score:9+i/10,summary:'模型的新能力',event_id:'同一模型发布'}))}),articles);
 assert.equal(result.diagnostics.selectedIds.length,1);assert.equal(result.diagnostics.selectedIds[0],sourceId(articles[1]));assert.ok(result.markdown.includes('来源：机器之心'));assert.ok(result.markdown.includes(canonicalArticleLink(wx)));
});
test('service scores each of six sources independently and preserves delivery on source-set change',async()=>{
 const data=new Map(),storage={get:async k=>data.get(k),put:async(k,v)=>data.set(k,v)};let calls=0;
 data.set('digest',{date:'2026-12-04',sourceBuiltAt:new Date(now).toISOString(),markdown:'old'});const delivery={status:'sent'};data.set('delivery',delivery);
 const fetcher=async(url,options)=>{
   if(url===env.RSS_URL)return new Response(aibase);
   if(url.includes('deepseek')){calls++;const input=JSON.parse(JSON.parse(options.body).messages[1].content);assert.equal(input.articles.length,1);return Response.json({choices:[{finish_reason:'stop',message:{content:JSON.stringify({items:input.articles.map(a=>({id:a.id,eligible:true,score:9,ratings:{novelty:3,impact:3,evidence:2,utility:1},summary:'模型进展',event_id:a.id}))})}}]});}
   const idx=WECHAT_SOURCES.findIndex(s=>s.url===url);assert.ok(idx>=0);return new Response(xml(row({link:wx.replace('idx=3',`idx=${idx+1}`),content:`独立正文 ${idx}`})));
 };
 const service=new NewsService(storage,env,readFileSync(new URL('../src/digest-prompt.txt',import.meta.url),'utf8'),fetcher,()=>now);
 const digest=await service.digest();assert.equal(calls,6);assert.equal(digest.articleCount,6);assert.equal(digest.sourceSet,'aibase24-wechat5-72-v1');assert.equal(data.get('digestGeneration').sources.length,6);
 await service.digest();assert.equal(calls,6);assert.equal(await service.send(),delivery);
});
