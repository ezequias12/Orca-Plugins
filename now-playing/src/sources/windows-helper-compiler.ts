// Selección de compilador, arquitectura real del equipo, caché atómica con bloqueo de publicación
// y verificación de binarios para el helper nativo WindowsBridge.cs.
// Módulo aislado y con dependencias inyectables para poder probar x64, ARM64 nativo,
// Node x64 emulado en ARM64, sin csc.exe y carreras concurrentes sin salir de Node.
import { execFile, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import { basename, join } from 'node:path'

export type WindowsArch = 'x64' | 'arm64' | 'x86' | 'unknown'
export type HelperCompilerTag = 'fwarm64' | 'fw64'
export type HelperTargetArch = 'arm64' | 'x64' | 'anycpu'

export const PE_MACHINE_I386 = 0x014c
export const PE_MACHINE_AMD64 = 0x8664
export const PE_MACHINE_ARM64 = 0xaa64

const MIN_EXE_BYTES = 4096
const MAX_EXE_BYTES = 20 * 1024 * 1024
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MAX_MS = 2000
const LOCK_SLEEP_MS = 15

/** Coincide con la convención nueva (`-<arch>-<compiler>-<12hex>.exe`) y la anterior (`-<12hex>.exe`). */
const OWN_BIN_RE =
  /^orca-centro-control-bridge-(?:(?:arm64|x64|anycpu)-(?:fwarm64|fw64)-)?[0-9a-f]{12}\.exe(?:\.sha256)?$/i
const OWN_TMP_RE =
  /^orca-centro-control-bridge-(?:(?:arm64|x64|anycpu)-(?:fwarm64|fw64)-)?[0-9a-f]{12}\.exe(?:\.sha256)?\.(?:tmp\.\d+\.[0-9a-f]+(?:\.exe|\.xml)?|lock)$/i
const LEGACY_TEMP_BIN_RE =
  /^orca-(?:centro-control-bridge|now-playing-smtc)-(?:(?:arm64|x64|anycpu)-(?:fwarm64|fw64)-)?[0-9a-f]{12}\.exe(?:\.sha256)?$/i

/**
 * Manifiesto Win32 para ejecutables AnyCPU en Windows 11 24H2+ ARM64:
 * permite que el cargador de Windows lance el CLR nativo de ARM64 (FrameworkArm64)
 * en vez de caer a emulación x64, manteniéndose inofensivo en x64 y Windows 10/11 anteriores.
 */
export const ARM64_PREFER_NATIVE_MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<assembly manifestVersion="1.0" xmlns="urn:schemas-microsoft-com:asm.v1" xmlns:asmv3="urn:schemas-microsoft-com:asm.v3">
  <asmv3:application>
    <asmv3:windowsSettings xmlns="http://schemas.microsoft.com/SMI/2024/WindowsSettings">
      <supportedArchitectures>amd64 arm64</supportedArchitectures>
    </asmv3:windowsSettings>
  </asmv3:application>
</assembly>
`

export type HostArchInfo = {
  hostArch: WindowsArch
  processArch: WindowsArch
  emulated: boolean
  detectedBy: string
}

export type SystemNetPaths = {
  systemRoot: string
  metaDir: string
  frameworkArm64Dir: string
  framework64Dir: string
}

export type CompileCandidate = {
  id: string
  label: string
  targetArch: HelperTargetArch
  compilerTag: HelperCompilerTag
  frameworkDir: string
  cscPath: string
  platformFlag: 'arm64' | 'x64' | 'anycpu'
  preferNativeArm64Manifest: boolean
  expectedMachines: readonly number[]
}

export type CompileEnvironment = {
  env?: NodeJS.ProcessEnv
  processArch?: string
  osMachine?: () => string
  exists?: (filePath: string) => boolean
  readFile?: (filePath: string, encoding: BufferEncoding) => string
  runCsc?: (
    cscPath: string,
    args: string[],
    onSpawn?: (child: ChildProcess) => void
  ) => Promise<void>
}

export type CandidateBuildOutcome =
  | {
      ok: true
      exePath: string
      hashPath: string
      cacheKey: string
      candidate: CompileCandidate
      fromCache: boolean
      peMachine: number | null
    }
  | {
      ok: false
      candidate: CompileCandidate
      detail: string
      cancelled?: boolean
    }

export type HelperPlanResult =
  | {
      permanentUnavailable: true
      reason: string
      host: HostArchInfo
      candidates: []
    }
  | {
      permanentUnavailable: false
      host: HostArchInfo
      candidates: CompileCandidate[]
      metaDir: string
    }

export function normalizeArchName(raw: string | undefined | null): WindowsArch {
  const s = (raw ?? '').trim().toLowerCase()
  if (!s) return 'unknown'
  if (s === 'arm64' || s === 'aarch64') return 'arm64'
  if (s === 'x64' || s === 'amd64' || s === 'x86_64') return 'x64'
  if (s === 'x86' || s === 'ia32' || s === 'i386' || s === 'i686') return 'x86'
  return 'unknown'
}

export function peMachineToArch(machine: number | null | undefined): WindowsArch {
  if (machine === PE_MACHINE_ARM64) return 'arm64'
  if (machine === PE_MACHINE_AMD64) return 'x64'
  if (machine === PE_MACHINE_I386) return 'x86'
  return 'unknown'
}

/** Resuelve las rutas de .NET Framework y WinMetadata desde `%SystemRoot%` (nunca `C:\Windows` fijo). */
export function resolveSystemNetPaths(env: NodeJS.ProcessEnv = process.env): SystemNetPaths {
  const rawRoot = (env.SystemRoot || env.SYSTEMROOT || env.WINDIR || env.windir || '').trim()
  const systemRoot = rawRoot || 'C:\\Windows'
  const netBase = join(systemRoot, 'Microsoft.NET')
  return {
    systemRoot,
    metaDir: join(systemRoot, 'System32', 'WinMetadata'),
    frameworkArm64Dir: join(netBase, 'FrameworkArm64', 'v4.0.30319'),
    framework64Dir: join(netBase, 'Framework64', 'v4.0.30319')
  }
}

/**
 * Detecta la arquitectura REAL del equipo (no solo `process.arch`).
 * Cuando Node/Orca corre como x64 emulado en Windows 11 ARM64:
 * - `process.arch` dice `x64` y `PROCESSOR_ARCHITECTURE` dice `AMD64`;
 * - `PROCESSOR_ARCHITEW6432`, `os.machine()` (libuv/IsWow64Process2) y la presencia de
 *   `%SystemRoot%\Microsoft.NET\FrameworkArm64` revelan que el equipo real es ARM64.
 */
export function detectHostArch(deps: Pick<CompileEnvironment, 'env' | 'processArch' | 'osMachine' | 'exists'> = {}): HostArchInfo {
  const env = deps.env ?? process.env
  const processArch = normalizeArchName(deps.processArch ?? process.arch)
  const exists = deps.exists ?? existsSync
  const paths = resolveSystemNetPaths(env)

  const wow64 = normalizeArchName(env.PROCESSOR_ARCHITEW6432)
  if (wow64 === 'arm64' || wow64 === 'x64') {
    return {
      hostArch: wow64,
      processArch,
      emulated: processArch !== 'unknown' && processArch !== wow64,
      detectedBy: 'PROCESSOR_ARCHITEW6432'
    }
  }

  let machineArch: WindowsArch = 'unknown'
  try {
    const fn = deps.osMachine ?? (typeof os.machine === 'function' ? () => os.machine() : undefined)
    if (fn) machineArch = normalizeArchName(fn())
  } catch {
    machineArch = 'unknown'
  }
  if (machineArch === 'arm64') {
    return {
      hostArch: 'arm64',
      processArch,
      emulated: processArch !== 'unknown' && processArch !== 'arm64',
      detectedBy: 'os.machine'
    }
  }

  const procEnvArch = normalizeArchName(env.PROCESSOR_ARCHITECTURE)
  if (procEnvArch === 'arm64') {
    return {
      hostArch: 'arm64',
      processArch,
      emulated: processArch !== 'unknown' && processArch !== 'arm64',
      detectedBy: 'PROCESSOR_ARCHITECTURE'
    }
  }

  if (processArch === 'arm64') {
    return { hostArch: 'arm64', processArch, emulated: false, detectedBy: 'process.arch' }
  }

  // En algunos entornos emulados antiguos `os.machine()` y `PROCESSOR_ARCHITEW6432` pueden no informar ARM64;
  // la carpeta `FrameworkArm64` o `SysArm32` bajo `%SystemRoot%` solo existen en Windows ARM64.
  const hasArm64Runtime =
    exists(join(paths.systemRoot, 'Microsoft.NET', 'FrameworkArm64')) ||
    exists(join(paths.systemRoot, 'SysArm32'))
  if (hasArm64Runtime) {
    return {
      hostArch: 'arm64',
      processArch,
      emulated: processArch !== 'unknown' && processArch !== 'arm64',
      detectedBy: 'SystemRoot/FrameworkArm64'
    }
  }

  if (machineArch === 'x64') {
    return {
      hostArch: 'x64',
      processArch,
      emulated: processArch !== 'unknown' && processArch !== 'x64',
      detectedBy: 'os.machine'
    }
  }

  if (procEnvArch !== 'unknown') {
    return {
      hostArch: procEnvArch,
      processArch,
      emulated: processArch !== 'unknown' && processArch !== procEnvArch,
      detectedBy: 'PROCESSOR_ARCHITECTURE'
    }
  }

  return {
    hostArch: processArch,
    processArch,
    emulated: false,
    detectedBy: 'process.arch'
  }
}

/** Directorio persistente de binarios compilados (por defecto `%LOCALAPPDATA%\orca-now-playing\bin`). */
export function defaultBinDir(env: NodeJS.ProcessEnv = process.env): string {
  const localAppData = env.LOCALAPPDATA
  if (localAppData && localAppData.trim()) {
    return join(localAppData, 'orca-now-playing', 'bin')
  }
  return join(os.tmpdir(), 'orca-now-playing-bin')
}

/**
 * Construye la lista ordenada de candidatos de compilación según la arquitectura real del equipo.
 * - En ARM64: nativo ARM64 (`FrameworkArm64` + `/platform:arm64` si el csc lo admite), luego
 *   `FrameworkArm64` + `AnyCPU` con manifiesto `supportedArchitectures` (corre nativo en Win11 24H2+),
 *   luego `Framework64` + `x64` (emulado), luego `AnyCPU` (con y sin manifiesto).
 * - En x64: `Framework64` + `x64`, luego `Framework64` + `AnyCPU`.
 */
export function planCompileCandidates(deps: Pick<CompileEnvironment, 'env' | 'processArch' | 'osMachine' | 'exists'> = {}): HelperPlanResult {
  const env = deps.env ?? process.env
  const exists = deps.exists ?? existsSync
  const paths = resolveSystemNetPaths(env)
  const host = detectHostArch(deps)

  const mediaWinmd = join(paths.metaDir, 'Windows.Media.winmd')
  const storageWinmd = join(paths.metaDir, 'Windows.Storage.winmd')
  const foundationWinmd = join(paths.metaDir, 'Windows.Foundation.winmd')
  if (!exists(mediaWinmd) || !exists(storageWinmd) || !exists(foundationWinmd)) {
    return {
      permanentUnavailable: true,
      reason: `Faltan los WinMetadata en ${paths.metaDir}`,
      host,
      candidates: []
    }
  }

  const hasFramework = (dir: string): boolean =>
    exists(join(dir, 'csc.exe')) &&
    exists(join(dir, 'System.Runtime.dll')) &&
    exists(join(dir, 'System.Runtime.InteropServices.WindowsRuntime.dll'))

  const hasArm64 = hasFramework(paths.frameworkArm64Dir)
  const hasX64 = hasFramework(paths.framework64Dir)
  const candidates: CompileCandidate[] = []

  if (host.hostArch === 'arm64') {
    if (hasArm64) {
      candidates.push({
        id: 'arm64-fwarm64',
        label: 'arm64 (FrameworkArm64 /platform:arm64)',
        targetArch: 'arm64',
        compilerTag: 'fwarm64',
        frameworkDir: paths.frameworkArm64Dir,
        cscPath: join(paths.frameworkArm64Dir, 'csc.exe'),
        platformFlag: 'arm64',
        preferNativeArm64Manifest: false,
        expectedMachines: [PE_MACHINE_ARM64]
      })
      candidates.push({
        id: 'anycpu-fwarm64',
        label: 'anycpu+manifest (FrameworkArm64)',
        targetArch: 'anycpu',
        compilerTag: 'fwarm64',
        frameworkDir: paths.frameworkArm64Dir,
        cscPath: join(paths.frameworkArm64Dir, 'csc.exe'),
        platformFlag: 'anycpu',
        preferNativeArm64Manifest: true,
        expectedMachines: [PE_MACHINE_I386, PE_MACHINE_AMD64, PE_MACHINE_ARM64]
      })
    }
    if (hasX64) {
      candidates.push({
        id: 'x64-fw64',
        label: 'x64 emulado (Framework64)',
        targetArch: 'x64',
        compilerTag: 'fw64',
        frameworkDir: paths.framework64Dir,
        cscPath: join(paths.framework64Dir, 'csc.exe'),
        platformFlag: 'x64',
        preferNativeArm64Manifest: false,
        expectedMachines: [PE_MACHINE_AMD64]
      })
      candidates.push({
        id: 'anycpu-fw64',
        label: 'anycpu+manifest (Framework64)',
        targetArch: 'anycpu',
        compilerTag: 'fw64',
        frameworkDir: paths.framework64Dir,
        cscPath: join(paths.framework64Dir, 'csc.exe'),
        platformFlag: 'anycpu',
        preferNativeArm64Manifest: true,
        expectedMachines: [PE_MACHINE_I386, PE_MACHINE_AMD64, PE_MACHINE_ARM64]
      })
      candidates.push({
        id: 'anycpu-plain-fw64',
        label: 'anycpu (Framework64)',
        targetArch: 'anycpu',
        compilerTag: 'fw64',
        frameworkDir: paths.framework64Dir,
        cscPath: join(paths.framework64Dir, 'csc.exe'),
        platformFlag: 'anycpu',
        preferNativeArm64Manifest: false,
        expectedMachines: [PE_MACHINE_I386, PE_MACHINE_AMD64, PE_MACHINE_ARM64]
      })
    }
  } else {
    if (hasX64) {
      candidates.push({
        id: 'x64-fw64',
        label: 'x64 (Framework64)',
        targetArch: 'x64',
        compilerTag: 'fw64',
        frameworkDir: paths.framework64Dir,
        cscPath: join(paths.framework64Dir, 'csc.exe'),
        platformFlag: 'x64',
        preferNativeArm64Manifest: false,
        expectedMachines: [PE_MACHINE_AMD64]
      })
      candidates.push({
        id: 'anycpu-fw64',
        label: 'anycpu (Framework64)',
        targetArch: 'anycpu',
        compilerTag: 'fw64',
        frameworkDir: paths.framework64Dir,
        cscPath: join(paths.framework64Dir, 'csc.exe'),
        platformFlag: 'anycpu',
        preferNativeArm64Manifest: false,
        expectedMachines: [PE_MACHINE_I386, PE_MACHINE_AMD64]
      })
    }
  }

  if (candidates.length === 0) {
    return {
      permanentUnavailable: true,
      reason: 'csc.exe o los ensamblados de .NET Framework 4 no están en %SystemRoot%\\Microsoft.NET',
      host,
      candidates: []
    }
  }

  return {
    permanentUnavailable: false,
    host,
    candidates,
    metaDir: paths.metaDir
  }
}

/** Lee el campo `Machine` de la cabecera PE (`0x8664` x64, `0xAA64` ARM64, `0x014C` x86/AnyCPU). */
export function readPeMachine(bytes: Uint8Array): number | null {
  if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return null
  const peOffset =
    (bytes[0x3c]! | (bytes[0x3d]! << 8) | (bytes[0x3e]! << 16) | (bytes[0x3f]! << 24)) >>> 0
  if (peOffset + 6 > bytes.length) return null
  if (
    bytes[peOffset] !== 0x50 ||
    bytes[peOffset + 1] !== 0x45 ||
    bytes[peOffset + 2] !== 0x00 ||
    bytes[peOffset + 3] !== 0x00
  ) {
    return null
  }
  return bytes[peOffset + 4]! | (bytes[peOffset + 5]! << 8)
}

/** Verifica cabecera PE ("MZ"), opcionalmente arquitectura PE, tamaño acotado y huella SHA-256 exacta. */
export function verifyCompiledExe(
  exePath: string,
  hashPath: string,
  expectedSourceHash: string,
  expectedMachines?: readonly number[]
): boolean {
  try {
    if (!existsSync(exePath) || !existsSync(hashPath)) return false
    const stat = lstatSync(exePath)
    if (!stat.isFile() || stat.size < MIN_EXE_BYTES || stat.size > MAX_EXE_BYTES) return false
    const hashStat = lstatSync(hashPath)
    if (!hashStat.isFile() || hashStat.size > 256) return false
    const bytes = readFileSync(exePath)
    if (bytes.length < MIN_EXE_BYTES || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false
    if (expectedMachines && expectedMachines.length > 0) {
      const machine = readPeMachine(bytes)
      if (machine === null || !expectedMachines.includes(machine)) return false
    }
    const exeSha = createHash('sha256').update(bytes).digest('hex')
    const stored = readFileSync(hashPath, 'utf8').trim()
    return stored === `${expectedSourceHash}:${exeSha}`
  } catch {
    return false
  }
}

/** Nombre de archivo de caché incluyendo arquitectura, compilador y hash del fuente. */
export function cacheExeName(candidate: Pick<CompileCandidate, 'targetArch' | 'compilerTag'>, cacheKey: string): string {
  return `orca-centro-control-bridge-${candidate.targetArch}-${candidate.compilerTag}-${cacheKey}.exe`
}

/** Hash corto (12 hex) del fuente + manifiesto opcional + identificador del candidato. */
export function computeCacheKey(source: string, candidate: Pick<CompileCandidate, 'id' | 'preferNativeArm64Manifest'>): string {
  const hash = createHash('sha256').update(source).update('\0').update(candidate.id)
  if (candidate.preferNativeArm64Manifest) hash.update('\0').update(ARM64_PREFER_NATIVE_MANIFEST)
  return hash.digest('hex').slice(0, 12)
}

/**
 * Limpia solo ejecutables viejos propios (convención nueva y legada) que no estén en uso.
 * Nunca toca archivos ajenos ni falla si un binario está bloqueado por otro proceso.
 */
export function cleanupStaleBinaries(dir: string, keepExeName: string, includeLegacyPattern = false): number {
  let removed = 0
  const keepExe = keepExeName.toLowerCase()
  const keepHash = keepExe ? `${keepExe}.sha256` : ''
  const pattern = includeLegacyPattern ? LEGACY_TEMP_BIN_RE : OWN_BIN_RE
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of entries) {
    const lower = name.toLowerCase()
    if (keepExe && (lower === keepExe || lower === keepHash)) continue
    const isTmp = OWN_TMP_RE.test(name)
    if (!pattern.test(name) && !isTmp) continue
    const full = join(dir, name)
    try {
      const st = lstatSync(full)
      if (!st.isFile()) continue
      if (isTmp && Date.now() - st.mtimeMs < 5 * 60_000) continue
      unlinkSync(full)
      removed += 1
    } catch {
      // En uso (EBUSY/EPERM) o ya borrado: omitir en silencio.
    }
  }
  return removed
}

function defaultRunCsc(cscPath: string, args: string[], onSpawn?: (child: ChildProcess) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(cscPath, args, { windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
      if (error) {
        const extra = [stderr, stdout]
          .map((s) => (typeof s === 'string' ? s.trim() : ''))
          .filter(Boolean)
          .join(' | ')
        reject(new Error(extra ? `${error.message}: ${extra.slice(0, 260)}` : error.message))
      } else {
        resolve()
      }
    })
    onSpawn?.(child)
  })
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function acquirePublishLock(lockPath: string): Promise<boolean> {
  const deadline = Date.now() + LOCK_WAIT_MAX_MS
  while (Date.now() < deadline) {
    try {
      writeFileSync(lockPath, `${process.pid}:${Date.now()}\n`, { flag: 'wx' })
      return true
    } catch {
      try {
        const st = lstatSync(lockPath)
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath)
          continue
        }
      } catch {
        // El dueño anterior acaba de soltar el lock: reintentar inmediatamente.
        continue
      }
      await sleepMs(LOCK_SLEEP_MS)
    }
  }
  return false
}

/**
 * Publica de forma coherente `tmpExe` y `tmpHash` bajo un lock exclusivo por archivo destino:
 * - Si otro proceso ya dejó un `exe` + `.sha256` válidos mientras compilábamos, conserva ese par intacto
 *   y descarta nuestros temporales (evita P1-B cuando `csc.exe` no es determinista).
 * - Solo actualiza `.sha256` cuando `renameSync(tmpExe, exePath)` tuvo éxito (`replacedExe === true`).
 *   Jamás sobrescribe `.sha256` con la huella de un binario descartado.
 */
export async function publishCompiledPair(params: {
  tmpExe: string
  tmpHash: string
  exePath: string
  hashPath: string
  cacheKey: string
  expectedMachines?: readonly number[]
}): Promise<{ ok: boolean; detail?: string }> {
  const { tmpExe, tmpHash, exePath, hashPath, cacheKey, expectedMachines } = params
  const lockPath = `${exePath}.lock`
  const locked = await acquirePublishLock(lockPath)
  try {
    // Si otro proceso ya publicó un par válido mientras compilábamos o esperábamos el lock, reutilizarlo.
    if (verifyCompiledExe(exePath, hashPath, cacheKey, expectedMachines)) {
      return { ok: true }
    }
    if (!locked) {
      return { ok: false, detail: 'otro proceso mantuvo bloqueada la publicación del helper' }
    }

    let replacedExe = false
    try {
      renameSync(tmpExe, exePath)
      replacedExe = true
    } catch {
      if (verifyCompiledExe(exePath, hashPath, cacheKey, expectedMachines)) {
        return { ok: true }
      }
      try {
        unlinkSync(exePath)
      } catch {
        // Bloqueado por otro proceso en ejecución: no tocar `.sha256`.
      }
      try {
        renameSync(tmpExe, exePath)
        replacedExe = true
      } catch {
        // Sigue bloqueado: nunca pisar `.sha256` con nuestro tmpHash perdedor.
        if (verifyCompiledExe(exePath, hashPath, cacheKey, expectedMachines)) {
          return { ok: true }
        }
        return { ok: false, detail: 'no pude reemplazar el binario bloqueado sin romper su huella' }
      }
    }

    if (replacedExe) {
      try {
        renameSync(tmpHash, hashPath)
      } catch {
        try {
          unlinkSync(hashPath)
        } catch {
          // ignorar
        }
        renameSync(tmpHash, hashPath)
      }
    }

    if (!verifyCompiledExe(exePath, hashPath, cacheKey, expectedMachines)) {
      return { ok: false, detail: 'no pude verificar la integridad del helper compilado' }
    }
    return { ok: true }
  } finally {
    if (locked) {
      try {
        unlinkSync(lockPath)
      } catch {
        // ignorar
      }
    }
  }
}

/**
 * Compila (o reutiliza de caché verificada) un candidato específico en `binDir`.
 * Nunca deja temporales huérfanos ni corrompe `.sha256` ante compilaciones concurrentes.
 */
export async function buildCandidate(params: {
  candidate: CompileCandidate
  csPath: string
  metaDir: string
  binDir: string
  cleanLegacyTemp?: boolean
  deps?: Pick<CompileEnvironment, 'readFile' | 'runCsc'>
  isCancelled?: () => boolean
  onSpawnCompile?: (child: ChildProcess | null) => void
}): Promise<CandidateBuildOutcome> {
  const { candidate, csPath, metaDir, binDir, cleanLegacyTemp = false, deps = {}, isCancelled, onSpawnCompile } = params
  const readSource = deps.readFile ?? ((p: string, enc: BufferEncoding) => readFileSync(p, enc))
  const runCsc = deps.runCsc ?? defaultRunCsc

  let tmpExe = ''
  let tmpHash = ''
  let tmpManifest = ''
  try {
    const source = readSource(csPath, 'utf8')
    const cacheKey = computeCacheKey(source, candidate)
    mkdirSync(binDir, { recursive: true })
    const exeName = cacheExeName(candidate, cacheKey)
    const exePath = join(binDir, exeName)
    const hashPath = `${exePath}.sha256`

    if (verifyCompiledExe(exePath, hashPath, cacheKey, candidate.expectedMachines)) {
      const peMachine = readPeMachine(readFileSync(exePath))
      cleanupStaleBinaries(binDir, basename(exePath), false)
      if (cleanLegacyTemp) cleanupStaleBinaries(os.tmpdir(), '', true)
      return { ok: true, exePath, hashPath, cacheKey, candidate, fromCache: true, peMachine }
    }

    if (isCancelled?.()) {
      return { ok: false, candidate, detail: 'compilación cancelada', cancelled: true }
    }

    const tag = `${process.pid}.${randomBytes(4).toString('hex')}`
    tmpExe = `${exePath}.tmp.${tag}.exe`
    tmpHash = `${hashPath}.tmp.${tag}`

    const args = [
      '/nologo',
      '/optimize+',
      `/platform:${candidate.platformFlag}`,
      '/target:exe',
      `/out:${tmpExe}`,
      `/r:${join(candidate.frameworkDir, 'System.Runtime.dll')}`,
      `/r:${join(candidate.frameworkDir, 'System.Runtime.InteropServices.WindowsRuntime.dll')}`,
      `/r:${join(metaDir, 'Windows.Media.winmd')}`,
      `/r:${join(metaDir, 'Windows.Storage.winmd')}`,
      `/r:${join(metaDir, 'Windows.Foundation.winmd')}`
    ]

    if (candidate.preferNativeArm64Manifest) {
      tmpManifest = `${exePath}.tmp.${tag}.xml`
      writeFileSync(tmpManifest, ARM64_PREFER_NATIVE_MANIFEST, 'utf8')
      args.push(`/win32manifest:${tmpManifest}`)
    }
    args.push(csPath)

    await runCsc(candidate.cscPath, args, (child) => onSpawnCompile?.(child))
    onSpawnCompile?.(null)

    if (isCancelled?.()) {
      return { ok: false, candidate, detail: 'compilación cancelada', cancelled: true }
    }

    if (!existsSync(tmpExe)) {
      return { ok: false, candidate, detail: `csc.exe (${candidate.label}) no produjo el ejecutable` }
    }

    const bytes = readFileSync(tmpExe)
    const peMachine = readPeMachine(bytes)
    if (
      bytes.length < MIN_EXE_BYTES ||
      bytes.length > MAX_EXE_BYTES ||
      peMachine === null ||
      (candidate.expectedMachines.length > 0 && !candidate.expectedMachines.includes(peMachine))
    ) {
      return { ok: false, candidate, detail: `cabecera PE inválida para ${candidate.label}` }
    }

    const exeSha = createHash('sha256').update(bytes).digest('hex')
    writeFileSync(tmpHash, `${cacheKey}:${exeSha}\n`, 'utf8')

    const pub = await publishCompiledPair({
      tmpExe,
      tmpHash,
      exePath,
      hashPath,
      cacheKey,
      expectedMachines: candidate.expectedMachines
    })
    if (!pub.ok) {
      return { ok: false, candidate, detail: pub.detail ?? 'error al publicar el helper' }
    }

    const finalMachine = readPeMachine(readFileSync(exePath))
    cleanupStaleBinaries(binDir, basename(exePath), false)
    if (cleanLegacyTemp) cleanupStaleBinaries(os.tmpdir(), '', true)
    return { ok: true, exePath, hashPath, cacheKey, candidate, fromCache: false, peMachine: finalMachine }
  } catch (error) {
    onSpawnCompile?.(null)
    if (isCancelled?.()) {
      return { ok: false, candidate, detail: 'compilación cancelada', cancelled: true }
    }
    return {
      ok: false,
      candidate,
      detail: error instanceof Error ? error.message : String(error)
    }
  } finally {
    onSpawnCompile?.(null)
    if (tmpExe) {
      try {
        unlinkSync(tmpExe)
      } catch {
        // ya fue renombrado o borrado
      }
    }
    if (tmpHash) {
      try {
        unlinkSync(tmpHash)
      } catch {
        // ya fue renombrado o borrado
      }
    }
    if (tmpManifest) {
      try {
        unlinkSync(tmpManifest)
      } catch {
        // ignorar
      }
    }
  }
}
