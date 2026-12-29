// Script autónomo de verificación en cualquier equipo Windows (x64 o ARM64, sin requerir CLI de Orca).
// Compila el helper C#, valida su cabecera PE, pide `system` dos veces, valida los campos,
// comprueba la vía genérica de GPU y el respaldo PowerShell, y muestra arquitectura real y diagnóstico.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  detectHostArch,
  peMachineToArch,
  planCompileCandidates,
  readPeMachine,
  resolveSystemNetPaths
} from '../src/sources/windows-helper-compiler.ts'
import { SmtcWindowsBridge } from '../src/sources/smtc-windows.ts'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function assert(cond, msg) {
  if (!cond) throw new Error(`FALLÓ: ${msg}`)
  console.log(`ok: ${msg}`)
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('Este script solo corre en Windows.')
    process.exit(1)
  }

  const host = detectHostArch()
  const paths = resolveSystemNetPaths()
  const plan = planCompileCandidates()
  console.log('=== Entorno Windows ===')
  console.log(
    JSON.stringify(
      {
        nodeVersion: process.version,
        processArch: process.arch,
        osMachine: typeof os.machine === 'function' ? os.machine() : 'n/a',
        hostArch: host.hostArch,
        emulated: host.emulated,
        detectedBy: host.detectedBy,
        systemRoot: paths.systemRoot,
        candidates: plan.permanentUnavailable ? [] : plan.candidates.map((c) => c.id),
        permanentUnavailable: plan.permanentUnavailable ? plan.reason : false
      },
      null,
      2
    )
  )

  const binDir = mkdtempSync(join(tmpdir(), 'orca-probar-win-'))
  const logs = []
  const bridge = new SmtcWindowsBridge({
    platform: 'win32',
    binDir,
    timeoutMs: 20_000,
    log: (m) => {
      logs.push(m)
      console.log(`[log] ${m}`)
    }
  })

  try {
    console.log('\n=== 1. Helper nativo (auto: NVML o vía genérica WDDM) ===')
    const s1 = await bridge.sampleSystem({ net: true, disk: true, gpu: true, processes: true })
    await sleep(450)
    const s2 = await bridge.sampleSystem({ net: true, disk: true, gpu: true, processes: true })

    assert(Boolean(s1 && s2), 'dos lecturas de `system` respondieron')
    assert(s1.ts > 0 && s2.ts >= s1.ts, `timestamps válidos (${s1.ts} -> ${s2.ts})`)
    assert(s2.cpuCount >= 1, `cpuCount válido (${s2.cpuCount} núcleos lógicos)`)
    assert(s2.net !== undefined, 'campo `net` presente')
    assert(s2.disk !== undefined, 'campo `disk` presente')
    assert(Array.isArray(s2.processes) && s2.processes.length > 0, `procesos válidos (${s2.processes?.length ?? 0} entradas)`)
    assert((s2.sysTotalTicks ?? 0) >= (s1.sysTotalTicks ?? 0), 'sysTotalTicks monotónico')

    const diag = bridge.getDiagnostics()
    const exeFiles = readdirSync(binDir).filter((f) => f.endsWith('.exe'))
    let peMachineHex = null
    let peArch = null
    if (exeFiles.length > 0) {
      const exePath = join(binDir, exeFiles[0])
      const machine = readPeMachine(readFileSync(exePath))
      peMachineHex = machine != null ? `0x${machine.toString(16).toUpperCase().padStart(4, '0')}` : null
      peArch = peMachineToArch(machine)
      console.log(`Binario compilado: ${exeFiles[0]} (PE Machine=${peMachineHex} -> ${peArch})`)
      assert(machine !== null, `cabecera PE válida (${peMachineHex})`)
    } else {
      console.log('Sin binario C# compilado (usó respaldo PowerShell).')
    }

    console.log(
      'Diagnóstico:',
      JSON.stringify(
        {
          ...diag,
          peMachine: peMachineHex,
          peArch,
          gpu1: s1.gpu ?? null,
          gpu2: s2.gpu ?? null,
          net2: s2.net ?? null,
          disk2: s2.disk ?? null
        },
        null,
        2
      )
    )

    if (s2.gpu) {
      assert(s2.gpu.name.length > 0, `GPU detectada: ${s2.gpu.name} (${s2.gpuSource ?? s2.gpu.source ?? 'n/a'})`)
      assert(s2.gpu.util >= 0 && s2.gpu.util <= 100, `uso de GPU en rango (${s2.gpu.util}%)`)
      if (s2.gpu.memKind === 'shared') {
        assert(s2.gpu.memTotal === null, 'GPU integrada no inventa VRAM total (memTotal=null, memKind=shared)')
      }
    } else {
      console.log('nota: no hay GPU hardware activa en este runner/equipo (válido en VM sin adaptador WDDM).')
    }

    console.log('\n=== 2. Vía genérica WDDM (forzada sin NVML) ===')
    const g1 = await bridge.sampleSystem({ net: false, disk: false, gpu: true, processes: false, gpuMode: 'generic' })
    await sleep(350)
    const g2 = await bridge.sampleSystem({ net: false, disk: false, gpu: true, processes: false, gpuMode: 'generic' })
    console.log('GPU genérica:', JSON.stringify({ gpuSource: g2?.gpuSource ?? null, gpu: g2?.gpu ?? null }))
    if (g2?.gpu) {
      assert(g2.gpu.temp === null, 'vía genérica no inventa temperatura (temp=null)')
      assert(g2.gpuSource === 'generic-d3dkmt' || g2.gpuSource === 'generic-pdh', `gpuSource=${g2.gpuSource}`)
    }
  } finally {
    bridge.stop()
    await sleep(120)
    rmSync(binDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }

  console.log('\n=== 3. Respaldo PowerShell (sin helper C#) ===')
  const psBridge = new SmtcWindowsBridge({ platform: 'win32', forceScript: true, timeoutMs: 20_000 })
  try {
    const p1 = await psBridge.sampleSystem({ net: true, disk: true, gpu: true, processes: true })
    await sleep(300)
    const p2 = await psBridge.sampleSystem({ net: true, disk: true, gpu: true, processes: true })
    assert(Boolean(p1 && p2), 'respaldo PowerShell respondió dos veces')
    assert(p2.fallback === true, 'respaldo PowerShell informa fallback=true')
    assert(p2.net !== null && p2.net !== undefined, 'respaldo PowerShell devuelve Red')
    assert(Array.isArray(p2.processes) && p2.processes.length > 0, `respaldo PowerShell devuelve Procesos (${p2.processes?.length ?? 0})`)
    console.log(
      'Respaldo PowerShell:',
      JSON.stringify({ hostArch: p2.hostArch, helperArch: p2.helperArch, gpuSource: p2.gpuSource, gpu: p2.gpu ?? null, disk: p2.disk ?? null, missing: p2.missing ?? [] })
    )
  } finally {
    psBridge.stop()
  }

  console.log('\nPROBAR-WINDOWS OK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
