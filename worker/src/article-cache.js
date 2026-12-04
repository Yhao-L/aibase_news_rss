// One object per content/rules fingerprint: reusable across daily coordinators.
// No public Worker route exposes this binding or the stored model decisions.
export const CACHE_TTL_MS=7*86400000;
export class ArticleDecisionCache {
  constructor(ctx){this.storage=ctx.storage;}
  async fetch(request){
    if(request.method==='GET'){
      const record=await this.storage.get('decision');
      if(!record || record.expiresAt<=Date.now())return new Response(null,{status:404});
      return Response.json(record);
    }
    if(request.method==='PUT'){
      const record=await request.json();
      if(!record || !Number.isFinite(record.expiresAt) || record.expiresAt<=Date.now() || record.expiresAt>Date.now()+CACHE_TTL_MS || typeof record.item?.eligible!=='boolean')return new Response(null,{status:400});
      await this.storage.put('decision',record);
      await this.storage.setAlarm(record.expiresAt);
      return new Response(null,{status:204});
    }
    return new Response(null,{status:405});
  }
  async alarm(){await this.storage.deleteAll();}
}
export function decisionCache(env){
  if(!env.ARTICLE_CACHE)return undefined;
  const stub=key=>env.ARTICLE_CACHE.get(env.ARTICLE_CACHE.idFromName(key));
  return {
    async get(key){const response=await stub(key).fetch('https://internal/decision');if(response.status===404)return undefined;if(!response.ok)throw new Error('cache read failed');return response.json();},
    async put(key,record){const response=await stub(key).fetch('https://internal/decision',{method:'PUT',body:JSON.stringify(record)});if(!response.ok)throw new Error('cache write failed');}
  };
}
