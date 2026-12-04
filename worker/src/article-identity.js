// Only source URLs supplied by our feeds can become clickable output links.
export function canonicalArticleLink(value) {
  if(typeof value!=='string' || value.length>4096 || /[\s<>"'`\\]/u.test(value))return null;
  let url;try{url=new URL(value);}catch{return null;}
  if(url.protocol!=='https:' || url.username || url.password || url.port)return null;
  if(url.hostname==='news.aibase.com' && /^\/(?:zh\/)?news\/\d+$/.test(url.pathname))return `https://news.aibase.com/zh/news/${url.pathname.split('/').at(-1)}`;
  if(url.hostname!=='mp.weixin.qq.com')return null;
  if(/^\/s\/[A-Za-z0-9_-]+$/.test(url.pathname))return `https://mp.weixin.qq.com${url.pathname}`;
  if(url.pathname!=='/s')return null;
  const biz=url.searchParams.get('__biz'),mid=url.searchParams.get('mid'),idx=url.searchParams.get('idx'),sn=url.searchParams.get('sn');
  if(!biz || !/^[A-Za-z0-9+/=]+$/.test(biz) || !/^\d+$/.test(mid||'') || !/^\d+$/.test(idx||'') || (sn && !/^[a-f0-9]{32}$/i.test(sn)))return null;
  const clean=new URL('https://mp.weixin.qq.com/s');
  for(const [key,val] of Object.entries({__biz:biz,mid,idx,sn}))if(val)clean.searchParams.set(key,val);
  return clean.href;
}

export function sourceId(article) {
  const link=canonicalArticleLink(article.link);if(!link)return undefined;
  const url=new URL(link);
  if(url.hostname==='news.aibase.com')return url.pathname.split('/').at(-1);
  if(url.pathname.startsWith('/s/'))return `wx:short:${url.pathname.slice(3)}`;
  return `wx:${url.searchParams.get('__biz')}:${url.searchParams.get('mid')}:${url.searchParams.get('idx')}`;
}
