// Traduce el identificador de Windows (AUMID o ejecutable) a un nombre legible y un color de acento.
import type { AppInfo } from './model.ts'

type Known = { match: string[]; label: string; accent: string }

// El orden importa: lo específico va antes que lo genérico (Edge/Brave antes que Chrome).
const KNOWN: Known[] = [
  { match: ['spotify'], label: 'Spotify', accent: '#1db954' },
  { match: ['bravesoftware', 'bravebrowser', 'brave.exe', 'brave'], label: 'Brave', accent: '#fb542b' },
  { match: ['msedge', 'microsoftedge', 'microsoft.edge'], label: 'Microsoft Edge', accent: '#0c88ce' },
  { match: ['vivaldi'], label: 'Vivaldi', accent: '#ef3939' },
  { match: ['opera'], label: 'Opera', accent: '#ff1b2d' },
  { match: ['chromium'], label: 'Chromium', accent: '#5b8def' },
  { match: ['chrome'], label: 'Chrome', accent: '#4285f4' },
  { match: ['firefox'], label: 'Firefox', accent: '#ff7139' },
  { match: ['vlc'], label: 'VLC', accent: '#ff7900' },
  { match: ['applemusic', 'apple.music', 'itunes'], label: 'Apple Music', accent: '#fa2d48' },
  { match: ['zunemusic', 'mediaplayer', 'groove', 'wmplayer'], label: 'Media Player', accent: '#0078d4' },
  { match: ['youtubemusic', 'youtube.music', 'music.youtube'], label: 'YouTube Music', accent: '#ff0000' },
  { match: ['youtube'], label: 'YouTube', accent: '#ff0033' },
  { match: ['tidal'], label: 'TIDAL', accent: '#0fb5a8' },
  { match: ['foobar2000'], label: 'foobar2000', accent: '#8d949e' },
  { match: ['musicbee'], label: 'MusicBee', accent: '#ffb400' },
  { match: ['deezer'], label: 'Deezer', accent: '#a238ff' },
  { match: ['amazonmusic', 'amazon.music'], label: 'Amazon Music', accent: '#00a8e1' },
  { match: ['aimp'], label: 'AIMP', accent: '#e53935' },
  { match: ['winamp'], label: 'Winamp', accent: '#f7d100' },
  { match: ['potplayer'], label: 'PotPlayer', accent: '#3f51b5' }
]

const FALLBACK_ACCENT = '#8a8f98'

export function resolveApp(appId: string): AppInfo {
  const id = (appId ?? '').trim()
  if (!id) return { id, label: 'Desconocido', accent: FALLBACK_ACCENT }
  const haystack = id.toLowerCase()
  const tokens = tokenSet(id)
  for (const known of KNOWN) {
    if (known.match.some((match) => matchesKnown(match, haystack, tokens))) {
      return { id, label: known.label, accent: known.accent }
    }
  }
  return { id, label: fallbackLabel(id), accent: accentFor(id) }
}

/**
 * Tokens del id por separadores y por camelCase, en minúsculas. Los matches cortos y sin
 * separador (`opera`, `vlc`, `chrome`, `brave`) solo coinciden como token entero: así
 * `CooperativePlayer` no es Opera ni `ChromecastPlayer` es Chrome.
 */
function tokenSet(id: string): Set<string> {
  const out = new Set<string>()
  for (const raw of id.split(/[^A-Za-z0-9]+/).filter(Boolean)) {
    out.add(raw.toLowerCase())
    for (const part of splitCamel(raw).split(' ')) if (part) out.add(part.toLowerCase())
  }
  return out
}

function matchesKnown(match: string, haystack: string, tokens: ReadonlySet<string>): boolean {
  // Matches compuestos con separador (`microsoft.edge`, `youtube.music`) son lo bastante
  // específicos para buscarlos como substring.
  if (/[.\-_ ]/.test(match)) return haystack.includes(match)
  return tokens.has(match)
}

/** Nombre legible para un AUMID o ejecutable que no conocemos: `CoolPlayer.exe` → `Cool Player`. */
function fallbackLabel(id: string): string {
  const base = id.split(/[\\/]+/).filter(Boolean).at(-1) ?? id
  const beforeBang = base.split('!')[0] ?? base
  const noExt = beforeBang.replace(/\.(exe|dll|msi)$/i, '')
  let tokens = noExt.split(/[._-]+/).map((token) => token.trim()).filter(Boolean)
  // Saca el hash final de los AUMID de la Store (`_8wekyb3d8bbwe`).
  if (tokens.length > 1 && looksLikeHash(tokens.at(-1)!)) tokens = tokens.slice(0, -1)
  // Descarta el prefijo de dominio invertido (`com.`, `io.github.`, `microsoft.`): queda el nombre.
  const dropFirst = new Set(['com', 'org', 'net', 'io', 'dev', 'app', 'microsoft', 'windows', 'google', 'mozilla', 'apple', 'github', 'www'])
  while (tokens.length > 1 && dropFirst.has(tokens[0]!.toLowerCase())) tokens = tokens.slice(1)
  const words = tokens.flatMap((token) => splitCamel(token).split(' ')).filter(Boolean)
  const label = words.map(capitalizeWord).join(' ').trim()
  return label || 'Desconocido'
}

const looksLikeHash = (token: string): boolean =>
  /^[a-z0-9]{8,}$/i.test(token) && /\d/.test(token) && /[a-z]/i.test(token)

function splitCamel(token: string): string {
  return token.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
}

const capitalizeWord = (word: string): string =>
  /^[a-z]/.test(word) ? word.charAt(0).toUpperCase() + word.slice(1) : word

/** Color estable y suave derivado del id, para apps que no conocemos. */
function accentFor(id: string): string {
  let hash = 0
  for (let i = 0; i < id.length; i += 1) hash = (Math.imul(hash, 31) + id.charCodeAt(i)) | 0
  return hslToHex(Math.abs(hash) % 360, 45, 55)
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = h / 360
  const sat = s / 100
  const lig = l / 100
  const channel = (p: number, q: number, t: number): number => {
    let turn = t
    if (turn < 0) turn += 1
    if (turn > 1) turn -= 1
    if (turn < 1 / 6) return p + (q - p) * 6 * turn
    if (turn < 1 / 2) return q
    if (turn < 2 / 3) return p + (q - p) * (2 / 3 - turn) * 6
    return p
  }
  const q = lig < 0.5 ? lig * (1 + sat) : lig + sat - lig * sat
  const p = 2 * lig - q
  const to = (value: number): string => Math.round(value * 255).toString(16).padStart(2, '0')
  return `#${to(channel(p, q, hue + 1 / 3))}${to(channel(p, q, hue))}${to(channel(p, q, hue - 1 / 3))}`
}
