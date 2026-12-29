import { assert, test } from 'orca/testing'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ARM64_PREFER_NATIVE_MANIFEST,
  buildCandidate,
  cacheExeName,
  computeCacheKey,
  detectHostArch,
  PE_MACHINE_AMD64,
  PE_MACHINE_ARM64,
  PE_MACHINE_I386,
  peMachineToArch,
  planCompileCandidates,
  publishCompiledPair,
  readPeMachine,
  resolveSystemNetPaths,
  verifyCompiledExe
} from '../src/sources/windows-helper-compiler.ts'
import { parseSystemReply, SmtcWindowsBridge } from '../src/sources/smtc-windows.ts'
import { computeProcessGroups } from '../src/system/metrics.ts'

function makeFakePe(machine: number, fillByte = 0x90): Buffer {
  const buf = Buffer.alloc(8192, fillByte)
  buf[0] = 0x4d // M
  buf[1] = 0x5a // Z
  const peOffset = 0x80
  buf.writeUInt32LE(peOffset, 0x3c)
  buf[peOffset] = 0x50 // P
  buf[peOffset + 1] = 0x45 // E
  buf[peOffset + 2] = 0x00
  buf[peOffset + 3] = 0x00
  buf.writeUInt16LE(machine, peOffset + 4)
  return buf
}

test('detectHostArch distingue x64, ARM64 nativo y Node x64 emulado en ARM64', () => {
  // 1. x64 nativo
  const x64 = detectHostArch({
    processArch: 'x64',
    osMachine: () => 'x86_64',
    env: { SystemRoot: 'D:\\Win', PROCESSOR_ARCHITECTURE: 'AMD64' },
    exists: () => false
  })
  assert.equal(x64.hostArch, 'x64')
  assert.equal(x64.processArch, 'x64')
  assert.equal(x64.emulated, false)

  // 2. ARM64 nativo
  const arm64Native = detectHostArch({
    processArch: 'arm64',
    osMachine: () => 'arm64',
    env: { SystemRoot: 'D:\\Win', PROCESSOR_ARCHITECTURE: 'ARM64' },
    exists: () => false
  })
  assert.equal(arm64Native.hostArch, 'arm64')
  assert.equal(arm64Native.processArch, 'arm64')
  assert.equal(arm64Native.emulated, false)

  // 3. Node x64 emulado en ARM64 detectado por PROCESSOR_ARCHITEW6432
  const emuByEnv = detectHostArch({
    processArch: 'x64',
    osMachine: () => 'x86_64',
    env: { SystemRoot: 'C:\\Windows', PROCESSOR_ARCHITECTURE: 'AMD64', PROCESSOR_ARCHITEW6432: 'ARM64' },
    exists: () => false
  })
  assert.equal(emuByEnv.hostArch, 'arm64')
  assert.equal(emuByEnv.processArch, 'x64')
  assert.equal(emuByEnv.emulated, true)

  // 4. Node x64 emulado en ARM64 detectado por os.machine() (IsWow64Process2 en libuv)
  const emuByMachine = detectHostArch({
    processArch: 'x64',
    osMachine: () => 'arm64',
    env: { SystemRoot: 'C:\\Windows', PROCESSOR_ARCHITECTURE: 'AMD64' },
    exists: () => false
  })
  assert.equal(emuByMachine.hostArch, 'arm64')
  assert.equal(emuByMachine.emulated, true)

  // 5. Node x64 emulado en ARM64 sin env ni os.machine -> detectado por FrameworkArm64 bajo %SystemRoot%
  const emuByDir = detectHostArch({
    processArch: 'x64',
    osMachine: () => 'x86_64',
    env: { SystemRoot: 'E:\\CustomWin', PROCESSOR_ARCHITECTURE: 'AMD64' },
    exists: (p) => p.toLowerCase().includes('e:\\customwin\\microsoft.net\\frameworkarm64')
  })
  assert.equal(emuByDir.hostArch, 'arm64')
  assert.equal(emuByDir.emulated, true)
})

test('resolveSystemNetPaths usa %SystemRoot% y planCompileCandidates ordena candidatos en ARM64, x64 y sin csc', () => {
  const customEnv = { SystemRoot: 'E:\\WinOS', PROCESSOR_ARCHITECTURE: 'ARM64' }
  const paths = resolveSystemNetPaths(customEnv)
  assert.equal(paths.systemRoot, 'E:\\WinOS')
  assert.equal(paths.metaDir, join('E:\\WinOS', 'System32', 'WinMetadata'))
  assert.equal(paths.frameworkArm64Dir, join('E:\\WinOS', 'Microsoft.NET', 'FrameworkArm64', 'v4.0.30319'))
  assert.equal(paths.framework64Dir, join('E:\\WinOS', 'Microsoft.NET', 'Framework64', 'v4.0.30319'))

  // ARM64 con FrameworkArm64 y Framework64: orden nativo ARM64 -> AnyCPU+manifest (fwarm64) -> x64 emulado -> AnyCPU (fw64).
  const armPlan = planCompileCandidates({
    env: customEnv,
    processArch: 'x64',
    osMachine: () => 'arm64',
    exists: () => true
  })
  assert.equal(armPlan.permanentUnavailable, false)
  if (!armPlan.permanentUnavailable) {
    assert.deepEqual(
      armPlan.candidates.map((c) => c.id),
      ['arm64-fwarm64', 'anycpu-fwarm64', 'x64-fw64', 'anycpu-fw64', 'anycpu-plain-fw64']
    )
    assert.equal(armPlan.candidates[0]!.platformFlag, 'arm64')
    assert.equal(armPlan.candidates[1]!.preferNativeArm64Manifest, true)
    assert.ok(armPlan.candidates[0]!.cscPath.startsWith('E:\\WinOS\\'))
  }

  // ARM64 sin FrameworkArm64 (solo Framework64): cae directo a x64 emulado y AnyCPU.
  const armOnlyX64 = planCompileCandidates({
    env: customEnv,
    processArch: 'arm64',
    osMachine: () => 'arm64',
    exists: (p) => !p.includes('FrameworkArm64')
  })
  assert.equal(armOnlyX64.permanentUnavailable, false)
  if (!armOnlyX64.permanentUnavailable) {
    assert.deepEqual(
      armOnlyX64.candidates.map((c) => c.id),
      ['x64-fw64', 'anycpu-fw64', 'anycpu-plain-fw64']
    )
  }

  // Sin csc.exe -> no disponible permanente (va directo a PowerShell sin reintentar csc).
  const noCsc = planCompileCandidates({
    env: customEnv,
    processArch: 'arm64',
    osMachine: () => 'arm64',
    exists: (p) => p.endsWith('.winmd')
  })
  assert.equal(noCsc.permanentUnavailable, true)

  // x64 nativo -> x64 luego anycpu.
  const x64Plan = planCompileCandidates({
    env: { SystemRoot: 'E:\\WinOS', PROCESSOR_ARCHITECTURE: 'AMD64' },
    processArch: 'x64',
    osMachine: () => 'x86_64',
    exists: (p) => !p.includes('FrameworkArm64') && !p.includes('SysArm32')
  })
  assert.equal(x64Plan.permanentUnavailable, false)
  if (!x64Plan.permanentUnavailable) {
    assert.deepEqual(
      x64Plan.candidates.map((c) => c.id),
      ['x64-fw64', 'anycpu-fw64']
    )
  }
})

test('la caché incluye arquitectura y compilador en el nombre y verifica la cabecera PE Machine', () => {
  const dir = mkdtempSync(join(tmpdir(), 'now-playing-pe-test-'))
  try {
    const keyArm = computeCacheKey('source', { id: 'arm64-fwarm64', preferNativeArm64Manifest: false })
    const keyX64 = computeCacheKey('source', { id: 'x64-fw64', preferNativeArm64Manifest: false })
    assert.notEqual(keyArm, keyX64)
    const armName = cacheExeName({ targetArch: 'arm64', compilerTag: 'fwarm64' }, keyArm)
    const x64Name = cacheExeName({ targetArch: 'x64', compilerTag: 'fw64' }, keyX64)
    assert.match(armName, /^orca-centro-control-bridge-arm64-fwarm64-[0-9a-f]{12}\.exe$/)
    assert.match(x64Name, /^orca-centro-control-bridge-x64-fw64-[0-9a-f]{12}\.exe$/)

    const armBytes = makeFakePe(PE_MACHINE_ARM64)
    const x64Bytes = makeFakePe(PE_MACHINE_AMD64)
    const anyBytes = makeFakePe(PE_MACHINE_I386)
    assert.equal(readPeMachine(armBytes), PE_MACHINE_ARM64)
    assert.equal(peMachineToArch(readPeMachine(armBytes)), 'arm64')
    assert.equal(peMachineToArch(readPeMachine(x64Bytes)), 'x64')
    assert.equal(peMachineToArch(readPeMachine(anyBytes)), 'x86')

    const armPath = join(dir, armName)
    const armHash = `${armPath}.sha256`
    writeFileSync(armPath, armBytes)
    writeFileSync(armHash, `${keyArm}:${createHash('sha256').update(armBytes).digest('hex')}\n`, 'utf8')
    assert.equal(verifyCompiledExe(armPath, armHash, keyArm, [PE_MACHINE_ARM64]), true)
    assert.equal(verifyCompiledExe(armPath, armHash, keyArm, [PE_MACHINE_AMD64]), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildCandidate pasa /win32manifest con supportedArchitectures en ARM64 AnyCPU y publishCompiledPair nunca pisa una huella válida', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'now-playing-cand-test-'))
  try {
    const plan = planCompileCandidates({
      env: { SystemRoot: 'E:\\WinOS', PROCESSOR_ARCHITECTURE: 'ARM64' },
      processArch: 'arm64',
      osMachine: () => 'arm64',
      exists: () => true
    })
    assert.equal(plan.permanentUnavailable, false)
    if (plan.permanentUnavailable) return

    const arm64Cand = plan.candidates[0]!
    const anyManifestCand = plan.candidates[1]!
    assert.equal(arm64Cand.id, 'arm64-fwarm64')
    assert.equal(anyManifestCand.id, 'anycpu-fwarm64')

    // Simular que legacy csc.exe rechaza /platform:arm64 con CS1672.
    const rArm = await buildCandidate({
      candidate: arm64Cand,
      csPath: 'WindowsBridge.cs',
      metaDir: plan.metaDir,
      binDir: dir,
      deps: {
        readFile: () => 'class Program { static void Main() {} }',
        runCsc: async () => {
          throw new Error("error CS1672: Invalid option 'arm64' for /platform")
        }
      }
    })
    assert.equal(rArm.ok, false)

    // Siguiente candidato (anycpu + manifest): verifica que pasa /win32manifest con supportedArchitectures.
    let sawManifestContent = ''
    const rAny = await buildCandidate({
      candidate: anyManifestCand,
      csPath: 'WindowsBridge.cs',
      metaDir: plan.metaDir,
      binDir: dir,
      deps: {
        readFile: () => 'class Program { static void Main() {} }',
        runCsc: async (_csc, args) => {
          const outArg = args.find((a) => a.startsWith('/out:'))!
          const mfArg = args.find((a) => a.startsWith('/win32manifest:'))!
          assert.ok(mfArg, 'debe incluir /win32manifest')
          sawManifestContent = readFileSync(mfArg.slice('/win32manifest:'.length), 'utf8')
          writeFileSync(outArg.slice('/out:'.length), makeFakePe(PE_MACHINE_I386))
        }
      }
    })
    assert.equal(rAny.ok, true)
    assert.equal(sawManifestContent, ARM64_PREFER_NATIVE_MANIFEST)

    // Simular publicación concurrente con segundo binario distinto: debe preservar el par ya publicado.
    if (rAny.ok) {
      const originalHash = readFileSync(rAny.hashPath, 'utf8').trim()
      const altExe = join(dir, 'alt.tmp.exe')
      const altHash = join(dir, 'alt.tmp.sha256')
      const altBytes = makeFakePe(PE_MACHINE_I386, 0xaa)
      writeFileSync(altExe, altBytes)
      writeFileSync(altHash, `${rAny.cacheKey}:${createHash('sha256').update(altBytes).digest('hex')}\n`, 'utf8')
      const pub = await publishCompiledPair({
        tmpExe: altExe,
        tmpHash: altHash,
        exePath: rAny.exePath,
        hashPath: rAny.hashPath,
        cacheKey: rAny.cacheKey,
        expectedMachines: anyManifestCand.expectedMachines
      })
      assert.equal(pub.ok, true)
      assert.equal(readFileSync(rAny.hashPath, 'utf8').trim(), originalHash)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sin csc.exe el puente cae a PowerShell con diagnóstico y mantiene red, disco, procesos y GPU útiles', async () => {
  if (process.platform !== 'win32') return
  const logs: string[] = []
  const bridge = new SmtcWindowsBridge({
    platform: 'win32',
    timeoutMs: 15_000,
    log: (m) => logs.push(m),
    compilerEnv: {
      env: { SystemRoot: 'Z:\\MissingWin', PROCESSOR_ARCHITECTURE: 'ARM64' },
      processArch: 'arm64',
      osMachine: () => 'arm64',
      exists: () => false
    }
  })
  try {
    const s1 = await bridge.sampleSystem({ net: true, disk: true, gpu: true, processes: true })
    assert.ok(s1)
    assert.equal(s1.unsupported, undefined)
    assert.equal(s1.fallback, true)
    assert.ok(s1.cpuCount >= 1)
    assert.ok(s1.net && typeof s1.net.rxBytes === 'number')
    assert.ok(s1.disk && typeof s1.disk.readBytes === 'number')
    assert.ok(Array.isArray(s1.processes) && s1.processes.length > 0)
    assert.ok(s1.gpu && s1.gpu.name.length > 0)
    assert.equal(s1.gpu?.temp, null)
    const diag = bridge.getDiagnostics()
    assert.equal(diag.usingFallback, true)
    assert.ok(diag.permanentFallbackReason)
    assert.ok(logs.some((l) => l.includes('Diagnóstico Windows:') && l.includes('powershell')))
  } finally {
    bridge.stop()
  }
})

test('vía genérica de GPU sin NVML funciona en esta máquina (discreta e integrada con memoria compartida)', async () => {
  if (process.platform !== 'win32') return
  const binDir = mkdtempSync(join(tmpdir(), 'now-playing-gpu-gen-'))
  const logs: string[] = []
  const bridge = new SmtcWindowsBridge({
    platform: 'win32',
    binDir,
    gpuMode: 'generic',
    timeoutMs: 15_000,
    log: (m) => logs.push(m)
  })
  try {
    const s1 = await bridge.sampleSystem({ net: false, disk: false, gpu: true, processes: false, gpuMode: 'generic' })
    await new Promise((r) => setTimeout(r, 150))
    const s2 = await bridge.sampleSystem({ net: false, disk: false, gpu: true, processes: false, gpuMode: 'generic' })
    assert.ok(s1 && s2)
    assert.ok(s2.gpu, 'la vía genérica debe detectar GPU en Windows')
    assert.ok(s2.gpu.name.length > 0)
    assert.equal(s2.gpu.temp, null)
    assert.ok(s2.gpuSource === 'generic-d3dkmt' || s2.gpuSource === 'generic-pdh')
    assert.ok(logs.some((l) => l.includes('Diagnóstico Windows:') && l.includes('generic-')))
    const exeName = readdirSync(binDir).find((f) => f.endsWith('.exe'))!
    assert.match(exeName, /^orca-centro-control-bridge-(?:x64|arm64|anycpu)-(?:fw64|fwarm64)-[0-9a-f]{12}\.exe$/)

    // Probar parseo de GPU integrada con memoria compartida (sin inventar VRAM total).
    const parsedIntegrated = parseSystemReply({
      ts: 2000,
      cpuCount: 12,
      gpuSource: 'generic-d3dkmt',
      gpu: {
        name: 'Qualcomm(R) Adreno(TM) X1-85 GPU',
        util: 14.5,
        memUsed: 420 * 1024 * 1024,
        memTotal: null,
        memKind: 'shared',
        sharedLimit: 8 * 1024 ** 3,
        temp: null,
        source: 'generic-d3dkmt'
      }
    })
    assert.equal(parsedIntegrated.gpu?.memKind, 'shared')
    assert.equal(parsedIntegrated.gpu?.memTotal, null)
    assert.equal(parsedIntegrated.gpu?.temp, null)
    assert.equal(parsedIntegrated.gpu?.sharedLimit, 8 * 1024 ** 3)
  } finally {
    bridge.stop()
    await new Promise((r) => setTimeout(r, 80))
    rmSync(binDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

test('CPU híbrida de 12+ núcleos normaliza el % de procesos al total del equipo (0..100%)', () => {
  // Simula 12 núcleos lógicos (Snapdragon X Elite / Intel híbrido): delta total = 12 * 10_000_000 ticks en 1 s.
  const deltaSys12Cores = 12 * 10_000_000
  const prev = new Map([
    ['10:1', { cpuTicks: 10_000_000 }],
    ['20:2', { cpuTicks: 5_000_000 }]
  ])
  // Proceso 10 usa 3 núcleos al 100% (= 25% del equipo); proceso 20 usa 6 núcleos al 100% (= 50% del equipo).
  const res = computeProcessGroups(
    prev,
    [
      { p: 10, c: 1, n: 'build.exe', t: 10_000_000 + 3 * 10_000_000, m: 500_000_000 },
      { p: 20, c: 2, n: 'video.exe', t: 5_000_000 + 6 * 10_000_000, m: 900_000_000 }
    ],
    deltaSys12Cores
  )
  assert.equal(Math.round(res.byCpu[0]!.cpu!), 50)
  assert.equal(Math.round(res.byCpu[1]!.cpu!), 25)
  assert.ok((res.byCpu[0]!.cpu ?? 0) <= 100)
})
