const C="psb-v22",F=["./","index.html","icon-192.png","icon-512.png","manifest.json"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(F)));self.skipWaiting();});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==C&&x!=="psb-share").map(x=>caches.delete(x)))));self.clients.claim();});
self.addEventListener("fetch",e=>{
  const r=e.request,u=new URL(r.url);
  if(r.method==="POST"&&u.pathname.endsWith("/share-target")){
    e.respondWith((async()=>{
      try{
        const fd=await r.formData(),c=await caches.open("psb-share");
        const files=fd.getAll("media").filter(f=>f&&typeof f!=="string");
        await c.put("__share/meta",new Response(JSON.stringify({title:fd.get("title")||"",text:fd.get("text")||"",url:fd.get("url")||"",n:files.length})));
        for(let i=0;i<files.length;i++)await c.put("__share/f"+i,new Response(files[i],{headers:{"Content-Type":files[i].type,"X-Name":encodeURIComponent(files[i].name||"file")}}));
      }catch(err){}
      return Response.redirect(new URL("./?share=1",self.registration.scope).href,303);
    })());
    return;
  }
  if(r.method!=="GET"||u.origin!==location.origin)return;
  e.respondWith(fetch(r,{cache:"no-cache"}).then(x=>{const y=x.clone();caches.open(C).then(c=>c.put(r,y));return x;}).catch(()=>caches.match(r)));
});
self.addEventListener("push",e=>{
  let p={};try{p=e.data.json();}catch(x){}
  const d=p.data||p.notification||p;
  e.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(l=>{
    if(l.some(c=>c.visibilityState==="visible"))return;
    return self.registration.showNotification(d.title||"PSB Chat",{body:d.body||"नया संदेश",icon:"icon-192.png",badge:"icon-192.png",tag:d.chat||"psb"});
  }));
});
self.addEventListener("notificationclick",e=>{
  e.notification.close();
  e.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(l=>{for(const c of l){if("focus" in c)return c.focus();}return clients.openWindow("./");}));
});
