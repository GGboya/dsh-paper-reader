import { readFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'

// startTranslation 返回时引擎可能还在执行 --version。此时删除模拟程序会触发真正的自动安装。
// 等待脚本写完 PID，再检查 busy 和执行既有的清理逻辑。
export async function waitForFakeBabeldoc(pidFile) {
  for (let i = 0; i < 250; i++) {
    try {
      if (/^\d+$/.test(readFileSync(pidFile, 'utf8').trim())) return
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    await setTimeout(20)
  }
  throw new Error('模拟翻译进程未能在 5 秒内启动')
}
