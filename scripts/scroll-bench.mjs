// Run with DPR_PAPER=<directory containing the original and .translations/v1>.
// Use an isolated local fixture, intercept /ask and never send data to a model.
// DPR_WORK selects a baseline checkout. ROUNDS sets the number of stops.
import {createRequire} from 'node:module'
import {join,basename,resolve} from 'node:path'
import {readFileSync, writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {once} from 'node:events'
const require = createRequire(import.meta.url)
const {chromium} = require('playwright')
const root = process.env.DPR_PAPER
const out = process.env.DPR_OUTPUT
const reader = join(process.env.DPR_WORK||process.cwd(),'reader')
const orig = join(root,basename(root)+'.pdf')
const service = createServer(async(req,res) => {
  const url = new URL(req.url,'http://localhost')
  const key = url.pathname.replace(/^\/paper-reader\//,'')
  function send(data,type='application/json') {
    res.setHeader('content-type',type)
    res.end(type==='application/json'?JSON.stringify(data):data)
  }
  if (['preview-worker.js','desk.js','evidence.js'].includes(key)) return send(readFileSync(join(reader,key)),'text/javascript')
  if (!key) return send(readFileSync(join(reader,'index.html'),'utf8').replaceAll('__DPR_VERSION__','test'),'text/html;charset=utf-8')
  if (/^vendor\/[\w.-]+$/.test(key)) return send(readFileSync(join(reader,key)),key.endsWith('.css')?'text/css':'text/javascript')
  if (key==='api/library') return send({topics:['T'],papers:[{topic:'T',name:'P'}],tree:[{name:'T',path:'T',papers:['P'],children:[]}]})
  if (key==='api/paper') return send({pageCount:23,hasTranscript:false,pdfPath:orig})
  if (key==='api/pdf') {
    const v = url.searchParams.get('variant')
    return send(readFileSync(!process.env.LONG&&['zh','dual'].includes(v)?join(root,'.translations',process.env.DPR_VERSION||'v1',v+'.pdf'):orig),'application/pdf')
  }
  if (key==='api/zh') return send({zh:!process.env.LONG,dual:!process.env.LONG,busy:false,activeId:'v1'})
  if (key==='api/formulas') return send({equations:[]})
  if (key==='api/theme/config') return send({pdfTheme:process.env.LIGHT?'light':'dark',pdfDarkStrength:3,pdfDarkChrome:true})
  if (key==='api/notes'||key==='api/highlights') return send({notes:[],highlights:[]})
  res.statusCode=404;send({})
})
service.listen(0,'127.0.0.1')
await once(service,'listening')
const url='http://127.0.0.1:'+service.address().port+'/paper-reader/?topic=T&name=P'
const browser=await chromium.launch({executablePath:process.env.DPR_BROWSER,headless:!process.env.HEADED})
const W=+(process.env.BENCH_W||1600), H=+(process.env.BENCH_H||950)
const ctx=await browser.newContext({viewport:{width:W,height:H},deviceScaleFactor:+(process.env.DPI||1),...(out && process.env.RECORD ? {recordVideo:{dir:out,size:{width:1280,height:720}}} : {})})
const p=await ctx.newPage()
const errors=[]
await p.addInitScript(limit=>{if(limit)localStorage.setItem('dpr.cacheMiB',limit)},process.env.LIMIT)
await p.addInitScript(()=>{
  const listen=EventTarget.prototype.addEventListener
  EventTarget.prototype.addEventListener=function(type,fn,...args) {
    if(type!=='wheel'||!this.id?.startsWith('pdf-pane'))return listen.call(this,type,fn,...args)
    return listen.call(this,type,function(e) {
      const t=performance.now()
      const r=fn.call(this,e)
      if(window.stats)window.stats.handlers.push(performance.now()-t)
      return r
    },...args)
  }
})
p.on('pageerror',e=>{errors.push(e.message);console.error(e.message)})
p.on('console',m=>{if(m.text().startsWith('preview'))console.error(m.text())})
p.setDefaultTimeout(8000)
const shot = async name => { if (out) await p.screenshot({path:join(out,name+'.png')}) }
const click = id => p.evaluate(id=>document.getElementById(id).click(),id)
const wait = n => p.waitForTimeout(n)
const pageSel = (v,n=1) => (v==='split'?'#pdf-pages-zh':'#pdf-pages')+' .page[data-page="'+n+'"][data-variant="'+(v==='split'?'zh':v)+'"]'
try {
  await p.goto(url)
  await p.waitForSelector('#pdf-pages .textLayer span')
  await wait(400)

  const mode = process.env.MODE || 'dual'
  if (mode !== 'orig') await click((mode==='independent'?'split':mode)+'-toggle')
  if (mode==='independent') await click('sync-toggle')
  await p.waitForSelector('#pdf-pages .textLayer span')
  await wait(Number(process.env.WARM||2000))
  await p.mouse.move(400,500)
  await p.evaluate(()=>{
    const pane=document.querySelector('#pdf-pane')
    pane.addEventListener('scroll',()=>window.lastScroll=performance.now(),{passive:true})
  })
  const rounds=Number(process.env.ROUNDS||30)
  for(let j=0;j<rounds;j++){
    const n=process.env.LONG?[300,8,305][j%3]:j%2?15:8
    const dy=await p.evaluate(({n,mode})=>{
      const pane=document.querySelector('#pdf-pane')
      const r=pane.getBoundingClientRect()
      const boxes=[document.querySelector('#pdf-pages')]
      if(mode==='split') boxes.push(document.querySelector('#pdf-pages-zh'))
      const pages=boxes.map(box=>[n-1,n].map(i=>box.querySelector('.page[data-page="'+i+'"]')))
      window.lastScroll=performance.now()
      const m=window.sample={times:[],frames:[],blank:0,low:0}
      let last=0,prev=''
      requestAnimationFrame(function tick(t){
        if(m.stop)return
        const state=pages.flat().map(el=>{
          const c=el.querySelector('canvas')
          return !c?'_':(c.dataset.hd==='high'||c.dataset.sharp?.endsWith('/high'))?'H':c.dataset.preview?'P':'N'
        }).join('')
        const now=performance.now()
        if(prev!==state){m.times.push([now,state]);prev=state}
        if(!state.match(/[^H]/))m.ready=true
        if(!m.released){
          if(last)m.frames.push(t-last)
          last=t
          const el=document.elementFromPoint(r.left+pane.clientWidth/2,r.top+pane.clientHeight/2)?.closest('.page')
          if(el&&!el.querySelector('canvas'))m.blank++
          if(el?.querySelector('canvas[data-preview]:not([data-sharp])'))m.low++
        }
        requestAnimationFrame(tick)
      })
      return pages[0][1].getBoundingClientRect().top-r.top-300
    },{n,mode})
    if(process.env.LONG) await p.evaluate(d=>document.querySelector('#pdf-pane').scrollTop+=d,dy)
    else for(let k=0;k<10;k++) await p.mouse.wheel(0,dy/10)
    await wait(40)
    await p.evaluate(()=>sample.released=true)
    await p.waitForFunction(()=>sample.ready,null,{timeout:2400}).catch(()=>{})
    await wait(50)
    const data=await p.evaluate(()=>{
      const m=sample;m.stop=true
      const times=m.times.map(([t,s])=>[Math.round(t-lastScroll),s])
      const hit=fn=>{const a=times.find(([,s])=>fn(s));return a?Math.max(0,a[0]):null}
      const center=hit(s=>s[1]==='H'&&(s.length===2||s[3]==='H'))
      const all=hit(s=>/^H+$/.test(s))
      const pixels=[...document.querySelectorAll('.page canvas')].reduce((a,c)=>a+c.width*c.height,0)
      return {center,all,times,blank:m.blank,low:m.low,frames:m.frames.map(t=>+t.toFixed(1)),pixels,cache:typeof hdBytes==='undefined'?0:hdBytes}
    })
    console.log(JSON.stringify({mode,n,j,...data}))
    if(j===0)await shot('settled-'+mode)
    await wait(Number(process.env.REST||320))
  }
  if(errors.length)throw Error(errors.join(','))
} finally {await ctx.close();await browser.close();service.close()}
