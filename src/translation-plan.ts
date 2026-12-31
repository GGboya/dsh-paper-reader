import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { dshHome } from './library.ts'

export type Plan = {
  pages: number; memoryMiB: number; rpm: number; tpm: number
}

export function validatePlan(value: unknown): Plan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('翻译设置格式错误')
  const raw = value as Record<string, unknown>
  function integer(field: string, fallback: number, min: number, max: number) {
    const n = raw[field] ?? fallback
    if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new Error(field + ' 参数超出范围')
    return n
  }
  return { pages: integer('pages',50,5,200), memoryMiB: integer('memoryMiB',4096,1024,16384),
    rpm: integer('rpm',0,0,100000), tpm: integer('tpm',0,0,100000000) }
}
const path = () => join(dshHome(), '.dsh-paper-reader', 'translation-plan.json')
export async function readPlan() {
  try { return validatePlan(JSON.parse(await readFile(path(),'utf8'))) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return validatePlan({})
    throw new Error('翻译计划文件损坏，请重新保存')
  }
}
export async function savePlan(input: unknown) {
  const plan = validatePlan(input)
  const file = path()
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID()
  await writeFile(temp,JSON.stringify(plan),{ mode:0o600,flag:'wx' })
  await rename(temp,file)
  return plan
}
