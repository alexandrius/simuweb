import {mkdirSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

// Use the browser's existing Playwright pipe, with no listening inspector port.
export async function profileBrowserWorkers(browser,{durationMs=10000,outputDirectory,match=url=>url.includes('qemu-system-aarch64'),onStarted=()=>{}}={}) {
  if(!Number.isInteger(durationMs)||durationMs<100||durationMs>30000)throw Error('Invalid worker profile duration')
  const cdp=await browser.newBrowserCDPSession(),pending=new Map(),sessions=[]
  let requestId=0
  const receive=({sessionId,message})=>{
    const reply=JSON.parse(message),key=sessionId+':'+reply.id,request=pending.get(key)
    if(!request)return
    pending.delete(key);clearTimeout(request.timer)
    reply.error?request.reject(Error(reply.error.message)):request.resolve(reply.result)
  }
  cdp.on('Target.receivedMessageFromTarget',receive)
  const send=(sessionId,method,params={})=>new Promise((resolve,reject)=>{
    const id=++requestId,key=sessionId+':'+id
    const timer=setTimeout(()=>{pending.delete(key);reject(Error('Worker profiler timed out: '+method))},10000)
    pending.set(key,{resolve,reject,timer})
    cdp.send('Target.sendMessageToTarget',{sessionId,message:JSON.stringify({id,method,params})}).catch(error=>{
      const request=pending.get(key);if(request){clearTimeout(timer);pending.delete(key);reject(error)}
    })
  })
  try {
    const {targetInfos}=await cdp.send('Target.getTargets')
    const targets=targetInfos.filter(target=>target.type==='worker'&&match(target.url))
    if(!targets.length)throw Error('No matching browser workers')
    for(const target of targets){
      const {sessionId}=await cdp.send('Target.attachToTarget',{targetId:target.targetId,flatten:false})
      sessions.push({sessionId,target})
    }
    await Promise.all(sessions.map(async({sessionId})=>{
      await send(sessionId,'Profiler.enable')
      await send(sessionId,'Profiler.setSamplingInterval',{interval:10000})
      await send(sessionId,'Profiler.start')
    }))
    await onStarted()
    await new Promise(resolve=>setTimeout(resolve,durationMs))
    const profiles=await Promise.all(sessions.map(async({sessionId,target},index)=>{
      const {profile}=await send(sessionId,'Profiler.stop')
      const hits=new Map()
      for(const id of profile.samples||[])hits.set(id,(hits.get(id)||0)+1)
      const top=profile.nodes.map(node=>({name:node.callFrame.functionName,url:node.callFrame.url,hits:hits.get(node.id)||0}))
        .filter(node=>node.hits).sort((a,b)=>b.hits-a.hits)
      if(outputDirectory){mkdirSync(outputDirectory,{recursive:true});writeFileSync(join(outputDirectory,`worker-${index}.cpuprofile`),JSON.stringify(profile))}
      return {targetId:target.targetId,url:target.url,samples:profile.samples?.length||0,top:top.slice(0,30),profile}
    }))
    if(outputDirectory)writeFileSync(join(outputDirectory,'summary.json'),JSON.stringify(profiles.map(({profile,...summary})=>summary),null,2)+'\n')
    return profiles
  } finally {
    await Promise.allSettled(sessions.map(({sessionId})=>cdp.send('Target.detachFromTarget',{sessionId})))
    for(const {timer,reject} of pending.values()){clearTimeout(timer);reject(Error('Worker profiler closed'))}
    pending.clear();cdp.off('Target.receivedMessageFromTarget',receive);await cdp.detach()
  }
}
