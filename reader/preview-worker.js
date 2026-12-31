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
let ready = false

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
    self.postMessage({i,bitmap,width:base.width,height:base.height,key:spec?.key},[bitmap])
    return true
  } finally {
    task = null
    page.cleanup()
  }
}
function wanted(i,spec) {
  return prediction?.key === spec.key && prediction.pages.includes(i)
}
async function pump() {
  if (running || !doc || paused) return
  running = true
  try {
    while (!paused) {
      if (!order.length && !ready) {
        ready = true
        self.postMessage({complete:true})
      }
      const spec = order.length ? null : prediction
      const i = order[0] ?? spec?.pages[0]
      if (!i) break
      active = {i,spec}
      try {
        await render(i,spec)
      } catch (err) {
        if (err?.name === 'RenderingCancelledException') continue
        if (!spec) throw err
        self.postMessage({skipped:i,key:spec.key})
      } finally { active = null }
      if (!spec) order.shift()
      else if (prediction?.key === spec.key) prediction.pages = prediction.pages.filter(n=>n!==i)
    }
  } catch (err) { self.postMessage({error:err.name}) }
  finally { running = false }
}
self.onmessage = async ({data}) => {
  if (data.order) order = data.order
  if (data.pause != null) paused = data.pause
  if (data.predict) prediction = data.predict
  if (paused || (active?.spec && !wanted(active.i,active.spec))) task?.cancel()
  if (data.pdf) {
    try {
      doc = await pdf.getDocument({data:data.pdf, ownerDocument, useWasm:false, wasmUrl:vendor,
        cMapUrl:vendor, cMapPacked:true, useSystemFonts:true, useWorkerFetch:true,
        isEvalSupported:false, maxImageSize:16_000_000,verbosity:0}).promise
    } catch(err) { self.postMessage({error:err.name}); return }
  }
  void pump()
}
