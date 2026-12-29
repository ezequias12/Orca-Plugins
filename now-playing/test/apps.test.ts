import { assert, test } from 'orca/testing'
import { resolveApp } from '../src/core/apps.ts'

test('reconoce las apps conocidas por su AUMID o ejecutable', () => {
  const cases: Array<[string, string]> = [
    ['SpotifyAB.SpotifyMusic_8wekyb3d8bbwe!App', 'Spotify'],
    ['Spotify.exe', 'Spotify'],
    ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'Chrome'],
    ['MSEdge', 'Microsoft Edge'],
    ['BraveSoftware.BraveBrowser_2p2ndbpt2v9kd!App', 'Brave'],
    ['firefox.exe', 'Firefox'],
    ['C:\\Program Files\\VideoLAN\\VLC\\vlc.exe', 'VLC'],
    ['AppleInc.iTunes_8wekyb3d8bbwe!iTunes', 'Apple Music'],
    ['Microsoft.ZuneMusic_8wekyb3d8bbwe!App', 'Media Player'],
    ['Google.YouTubeMusic!App', 'YouTube Music'],
    ['TIDAL.exe', 'TIDAL'],
    ['foobar2000.exe', 'foobar2000'],
    ['MusicBee.exe', 'MusicBee']
  ]
  for (const [id, label] of cases) assert.equal(resolveApp(id).label, label, id)
})

test('conserva el id tal cual y da un acento hex válido', () => {
  const app = resolveApp('  Spotify.exe  ')
  assert.equal(app.id, 'Spotify.exe')
  assert.match(app.accent, /^#[0-9a-f]{6}$/i)
  assert.equal(resolveApp('SPOTIFY.EXE').label, 'Spotify')
})

test('sin conocer la app, el nombre sale del ejecutable o del AUMID', () => {
  assert.equal(resolveApp('C:\\Apps\\CoolPlayer.exe').label, 'Cool Player')
  assert.equal(resolveApp('myradio').label, 'Myradio')
  const fromAumid = resolveApp('com.example.musicthing_9f8e7d6c5b!App')
  assert.equal(fromAumid.label, 'Example Musicthing')
  assert.match(fromAumid.accent, /^#[0-9a-f]{6}$/i)
})

test('el acento de respaldo es estable para el mismo id', () => {
  assert.equal(resolveApp('myradio').accent, resolveApp('myradio').accent)
})

test('los tokens cortos solo coinciden como palabra entera, no dentro de otra palabra', () => {
  assert.equal(resolveApp('CooperativePlayer.exe').label, 'Cooperative Player')
  assert.notEqual(resolveApp('ChromecastPlayer.exe').label, 'Chrome')
  assert.notEqual(resolveApp('novlcplayer.exe').label, 'VLC')
  assert.equal(resolveApp('vlc.exe').label, 'VLC')
  assert.equal(resolveApp('OperaGX.exe').label, 'Opera')
})

test('un id vacío es Desconocido con acento neutro', () => {
  assert.deepEqual(resolveApp(''), { id: '', label: 'Desconocido', accent: '#8a8f98' })
  assert.equal(resolveApp('   ').label, 'Desconocido')
})
