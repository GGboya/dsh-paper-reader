// Each pane owns a worker. Render the navigation strip once, then accept a
// bounded list of predicted pages. Only transferred bitmaps leave the worker.
import * as pdf from './vendor/pdf.min.mjs'
const vendor = new URL('./vendor/', self.location.href).href
pdf.GlobalWorkerOptions.workerSrc = vendor + 'pdf.worker.min.mjs'
const ownerDocument = {
  fonts: self.fonts,
  createElement(name) {
    if (name === 'canvas') return new OffscreenCanvas(1, 1)
    throw new Error('Requires DOM')
  },
}
let doc, order = [], paused = false, running = false, task, prediction, active
let lowresComplete = false, primed = false, initialOrder = 0
let napper = null
let hold = false

function nap(ms) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise(resolve => {
    let timer
    const done = () => {
      clearTimeout(timer)
      if (napper === done) napper = null
      resolve()
    }
    napper = done
    timer = setTimeout(done, ms)
  })
}

function stopActive() {
  if (active) task?.cancel?.()
}

async function render(i, spec) {
  const page = await doc.getPage(i)
  try {
    if (paused || (spec && !wanted(i,spec))) return false
    const base = page.getViewport({scale:1})
    const scale = spec ? spec.scale : 480/Math.max(base.width,base.height)
    const viewport = page.getViewport({scale})
    const w = Math.max(1, Math.round(viewport.width*(spec?.density || 1)))
    const h = Math.max(1, Math.round(viewport.height*(spec?.density || 1)))
    if (spec && (w*h>spec.limit || Math.max(w,h)>4096)) return false
    let factor = spec ? Math.min(spec.factor,4096/Math.max(w,h),Math.sqrt(spec.pixels/(w*h))) : 1
    if (factor < 1.35) factor = 1
    const started = performance.now()
    if (spec) self.postMessage({trace:{phase:'start',i,key:spec.key,at:started,w,h,factor:+factor.toFixed(2)}})
    const c = new OffscreenCanvas(Math.floor(w*factor),Math.floor(h*factor))
    task = page.render({
      canvasContext:c.getContext('2d',{alpha:false}), viewport,
      transform:[c.width/viewport.width,0,0,c.height/viewport.height,0,0],
      ...(spec ? {} : {intent:'print',annotationMode:0}),
    })
    await task.promise
    if (paused || (spec && !wanted(i,spec))) return false
    let result = c
    if (factor > 1) {
      result = new OffscreenCanvas(w,h)
      const ctx = result.getContext('2d',{alpha:false})
      ctx.imageSmoothingQuality = factor === 2 ? 'low' : 'high'
      ctx.drawImage(c,0,0,w,h)
      c.width = c.height = 0
    }
    const bitmap = result.transferToImageBitmap()
    const elapsed = performance.now()-started
    self.postMessage({i,bitmap,width:base.width,height:base.height,key:spec?.key,
      urgent:!!spec?.urgent,ms:spec?Math.round(elapsed):0},[bitmap])
    return spec ? elapsed : true
  } finally {
    task = null
    page.cleanup()
  }
}
function wanted(i,spec) {
  return prediction?.key === spec.key && prediction.pages.includes(i)
}
// Sharp predictions get the first six low-resolution previews time to land,
// then take priority. A stop-time request is urgent and preempts both queues.
function nextWork() {
  const sharp = prediction?.pages.length ? prediction : null
  const low = order.length ? order[0] : null
  if (sharp && (prediction.urgent || (!hold && (low == null || primed)))) return sharp
  if (low != null) return {low}
  return null
}
async function pump() {
  if (running || !doc || paused) return
  running = true
  try {
    while (!paused) {
      if (!order.length && !lowresComplete) {
        lowresComplete = true
        self.postMessage({complete:true})
      }
      const work = nextWork()
      if (!work) break
      const spec = work.low ? null : prediction
      const i = work.low ? work.low : spec.pages[0]
      active = {i,spec}
      let took = 0
      try {
        took = await render(i,spec)
      } catch (err) {
        if (err?.name === 'RenderingCancelledException') continue
        if (!spec) throw err
        self.postMessage({skipped:i,key:spec.key})
      } finally { active = null }
      if (!spec) {
        order.shift()
        if (!primed && initialOrder - order.length >= Math.min(6, initialOrder)) primed = true
      } else if (prediction?.key === spec.key) {
        prediction.pages = prediction.pages.filter(n=>n!==i)
        // Urgency applies only to the request that preempted the queue.
        prediction.urgent = false
      }
      // Very light pages can finish in a few milliseconds each. Without a
      // gap their bitmap transfers flood the compositor and evict useful
      // cache entries. Slow pages already exceed the gap and are unaffected.
      if (spec && prediction?.pages.length) {
        if (spec.burst > 0) spec.burst--
        if (spec.burst === 0) await nap((prediction.spacing||0) - took)
      }
    }
  } catch (err) { self.postMessage({error:err.name}) }
  finally { running = false }
}
self.onmessage = async ({data}) => {
  if (data.order) {
    order = data.order
    initialOrder = order.length
    primed = false
    lowresComplete = false
  }
  if (data.pause != null) {
    paused = data.pause
    if (paused) napper?.()
  }
  if (data.hold != null) {
    hold = data.hold
    if (hold && active?.spec) stopActive()
  }
  if (data.predict) {
    prediction = data.predict
    if (prediction.urgent) {
      hold = false
      napper?.()
    }
    // A changed plan invalidates work outside its window. An urgent stop-time
    // plan also supersedes speculative work for a different page.
    if (prediction.urgent && active && active.i !== prediction.pages[0]) stopActive()
    else if (active?.spec && !wanted(active.i,active.spec)) stopActive()
  }
  if (paused) stopActive()
  if (data.pdf) {
    try {
      doc = await pdf.getDocument({data:data.pdf, ownerDocument, useWasm:false, wasmUrl:vendor,
        cMapUrl:vendor, cMapPacked:true, useSystemFonts:true, useWorkerFetch:true,
        isEvalSupported:false, maxImageSize:16_000_000,verbosity:0}).promise
    } catch(err) { self.postMessage({error:err.name}); return }
    self.postMessage({ready:true})
  }
  void pump()
}
