# Centro de Control

Panel lateral de Orca que combina el reproductor multimedia de Windows (**SMTC**) con un monitor
de recursos en tiempo real (CPU, memoria, GPU, red, disco y procesos), más dos ítems
independientes en la barra de estado. Sin red, sin credenciales y sin dependencias externas.

| macOS Oscuro | macOS Claro | Vercel | OpenCode |
| --- | --- | --- | --- |
| <img src="../docs/now-playing/macos-oscuro.png" width="200" alt="Centro de Control en tema macOS Oscuro con música compacta y monitor de sistema detallado"> | <img src="../docs/now-playing/macos-claro.png" width="200" alt="Centro de Control en tema macOS Claro"> | <img src="../docs/now-playing/vercel.png" width="200" alt="Centro de Control en tema Vercel monocromo"> | <img src="../docs/now-playing/opencode.png" width="200" alt="Centro de Control en tema OpenCode New Dark estilo terminal"> |

| Música grande | Detalle de CPU | Ajustes |
| --- | --- | --- |
| <img src="../docs/now-playing/musica-grande.png" width="240" alt="Reproductor expandido con tapa grande, controles completos, escuchado recién y sistema compacto"> | <img src="../docs/now-playing/detalle-cpu.png" width="240" alt="Vista detallada de CPU con gráfico ampliado y barras por núcleo"> | <img src="../docs/now-playing/ajustes.png" width="240" alt="Hoja de ajustes con selector visual de 5 temas, estilo de gráficos y barra de estado"> |

## Qué trae

- **Tamaños a gusto.** Un divisor entre música y monitor reparte el alto: se arrastra (o se mueve
  con flechas, Inicio y Fin) y cada sección se acomoda al espacio que le toca. La música pasa de fila
  compacta a tapa lateral y a tapa grande; el monitor, de tarjetas completas a mosaicos. Doble clic
  restablece el reparto. La posición se guarda al soltar.
- **Música (SMTC).** Funciona con Spotify, YouTube Music, Chrome, Edge, Brave, Firefox, VLC, Apple
  Music y cualquier app compatible con SMTC en Windows. En modo grande suma tapa amplia, tiempos,
  aleatorio y repetir (si la app los habilita), selector de sesión y la lista informativa
  «Escuchado recién» (hasta 10 pistas vistas en esta sesión, solo en memoria).
- **Volumen por app.** En modo compacto es un ícono junto a los controles que silencia al hacer clic
  con un slider corto al lado (en paneles angostos aparece al pasar el mouse o enfocarlo con teclado);
  en modo grande acompaña a los controles. La rueda del mouse sobre el control ajusta ±5%. Se lee y aplica sobre el **mezclador de volumen de Windows**
  (Core Audio: `IAudioSessionManager2` / `ISimpleAudioVolume`). El control aparece solo cuando la app
  tiene sesión de audio en el dispositivo de salida predeterminado; con el respaldo PowerShell se
  oculta. Se arrastra con el mouse (pasos de 1%), con teclado (flechas ±5%, Re Pág/Av Pág ±10%,
  Inicio 0%, Fin 100%) y el botón de silencio recuerda el último volumen distinto de cero para
  restaurarlo. Subir el volumen quita el silencio automáticamente.
- **Monitor de recursos.** CPU total y barras por núcleo a todo el ancho (legibles también en CPUs
  híbridas o de 12–32 núcleos), memoria, GPU (NVIDIA vía `nvml.dll`, o vía genérica WDDM por
  `DXGI` + `D3DKMTQueryStatistics` + `PDH` en inglés para Qualcomm Adreno, Intel y AMD; en GPU
  integrada muestra memoria compartida sin inventar VRAM total y solo muestra temperatura si está
  disponible), red (bajada/subida), disco (E/S y espacio en C:) y top procesos agrupados por
  ejecutable y normalizados al total del equipo (0–100%). Tocar una tarjeta abre su detalle con
  etiquetas de escala y ventana temporal; pasar el mouse muestra el valor en ese momento.
- **5 temas y ajustes.** Selector visual para *macOS Oscuro*, *macOS Claro*, *Vercel*, *OpenCode*
  (paleta OpenCode New Dark de terminal) y *Orca* (automático según tokens del tema activo de Orca);
  estilo de gráfico (Área / Línea / Barras), color (Métrica / Acento / Uso), densidad, fondo con
  tapa y qué tarjetas mostrar. Los cambios de preferencias se sincronizan al instante en todos los
  paneles abiertos.
- **Dos ítems de barra de estado.** Música (`Título · Artista` o `Solo título`) y sistema
  (elegís entre CPU, RAM, GPU y Red; tono de aviso solo ante uso alto sostenido). Los intervalos de
  1 s, 2 s y 5 s del panel se respetan también con la barra de estado activa.

## Instalar

La carpeta y el identificador del plugin siguen siendo `now-playing` (`local.now-playing`):

```sh
orca plugin dev load ./now-playing
```

Necesita Orca 1.4.300 o posterior y Windows 10/11 para música y métricas extendidas. No hay que
compilar ni instalar paquetes.

## Cómo funciona, consumo y permisos

- **Un solo helper nativo compartido** (`src/sources/WindowsBridge.cs`), compilado una sola vez con
  el `csc.exe` integrado de .NET Framework 4 mediante `src/sources/windows-helper-compiler.ts` (sin
  paquetes NuGet). Las rutas se resuelven desde `%SystemRoot%` y el binario se publica de forma
  coherente bajo lock exclusivo en `%LOCALAPPDATA%\orca-now-playing\bin` con arquitectura y
  compilador en el nombre (`orca-centro-control-bridge-<arch>-<compiler>-<hash>.exe`), verificación
  de cabecera PE y SHA-256 antes de ejecutar, prueba real de arranque (`info`) y limpieza automática
  de versiones viejas propias.
- **Respaldo PowerShell útil y recuperación automática.** Si `csc.exe` no está disponible o falla de
  forma transitoria, `src/sources/smtc-bridge.ps1` mantiene operativos SMTC, red, disco E/S,
  procesos y GPU (avisando en el panel qué sensor falta, como la temperatura de GPU); el volumen
  por app queda oculto porque esa API de Core Audio solo vive en el helper nativo. Ante fallos
  transitorios el puente reintenta compilar con espera acotada y vuelve al helper nativo sin
  reiniciar Orca; una cancelación durante compilación no cuenta como fallo. El helper asocia cada
  sesión SMTC con su sesión de audio por ruta de ejecutable, familia de paquete MSIX o nombre de
  proceso, y aplica los cambios a todas las sesiones coincidentes.
- **CPU, memoria y espacio de disco** se leen directo en Node (`os` y `fs.promises.statfs` cada
  30 s). Si solo está encendida la barra de estado con CPU/RAM, el helper no se levanta.
- **Diagnóstico.** Emite una línea en `orca plugin logs local.now-playing` con la arquitectura real
  del equipo, la del helper y la fuente de GPU activa (`nvml`, `generic-d3dkmt`, `generic-pdh` o
  `powershell`).
- **Consumo medido en vivo (5 minutos / 332 s a 1 s, Windows 11 x64, 8 hilos lógicos, GTX 1650 SUPER + Intel UHD 630):**
  - Helper en vivo con música + monitor completo + NVML a 1 s (barra activa): **39,64 MB** de
    memoria privada promedio (máx. **39,73 MB**, delta entre t=60 s y t=332 s **0,00 MB**) y
    **0,099% CPU** total (`337/337` muestras continuas sin huecos, mediana `1010 ms`).
  - Helper con vía genérica de GPU (`D3DKMT + PDH`) sobre GTX 1650 SUPER a 1 s: **25,34 MB** priv.
    prom. (máx. **25,54 MB**, delta t=60..332 s **0,00 MB**) y **0,107% CPU** total.
  - Helper con vía genérica de GPU (`D3DKMT + PDH`) sobre Intel UHD 630 integrada a 1 s: **25,26 MB**
    priv. prom. (máx. **25,67 MB**, memoria compartida sin VRAM inventada) y **0,067% CPU** total.
  - Helper solo con música (SMTC a 1 s): **18,71 MB** priv. prom. (máx. **18,85 MB**) y **0,004% CPU**.
  - Todo apagado o solo barra de CPU/RAM: el helper se cierra tras 4 s de gracia (**0 MB, 0% CPU**,
    0 procesos huérfanos).
- **Permisos:** solo `storage:own` para guardar preferencias (`prefs-v2`, con migración automática
  de `prefs-v1`). Sin red ni credenciales.

## Compatibilidad con Windows 11 ARM64 (estado honesto)

El soporte para Windows 11 ARM64 (por ejemplo Snapdragon X) está **diseñado e implementado, pero
todavía NO fue ejecutado en un equipo ARM64 real**:

- **Implementado para ARM64:** detección de la arquitectura real del equipo incluso con Orca/Node
  x64 emulado (`PROCESSOR_ARCHITEW6432`, `os.machine()`, `%SystemRoot%\Microsoft.NET\FrameworkArm64`
  e `IsWow64Process2` dentro del helper); selección ordenada de candidatos (`FrameworkArm64`
  `/platform:arm64` → `FrameworkArm64` `AnyCPU` + manifiesto `<supportedArchitectures>amd64 arm64</supportedArchitectures>`
  para ejecutar en CLR nativo ARM64 en Windows 11 24H2+ → `Framework64` `x64` emulado → `AnyCPU` →
  PowerShell); offsets de estructuras Win32 verificados para 64 bits LLP64 (`MIB_IF_ROW2`,
  `SYSTEM_PROCESS_INFORMATION`, `DISK_PERFORMANCE`, `D3DKMT_QUERYSTATISTICS`); GPU genérica sin
  NVML con memoria compartida y sin temperatura inventada; barras legibles para 12–32 núcleos.
- **Probado en esta PC x64:** helper C# compilado con PE `0x8664`, vía genérica `D3DKMT + PDH`
  sobre NVIDIA GTX 1650 SUPER y sobre la integrada Intel UHD Graphics 630 (memoria compartida),
  compilación de `AnyCPU` con `/win32manifest`, respaldo PowerShell completo, y tests unitarios con
  arquitectura ARM64 nativa y Node x64 emulado en ARM64 simulados.
- **Pendiente de confirmar en hardware ARM64 real (o runner `windows-11-arm`):** compilación y
  arranque real de `FrameworkArm64\v4.0.30319\csc.exe`, arquitectura real del proceso helper bajo
  CLR ARM64 y lectura real de GPU Qualcomm Adreno. Para verificarlo en un equipo ARM64 real:

```sh
node now-playing/scripts/probar-windows.mjs
```

También hay un workflow preparado en `.github/workflows/probar-windows.yml` para correr ese script
en `windows-latest` y `windows-11-arm`.

## Límites

- En macOS/Linux muestra CPU, memoria y espacio de disco; SMTC y las métricas nativas de Windows se
  ocultan sin error.
- En GPU no NVIDIA (o sin `nvml.dll`), la temperatura no se muestra porque WDDM/PDH no la expone
  de forma estándar sin privilegios elevados.
- «Escuchado recién» guarda únicamente las pistas vistas en la sesión actual de Orca: SMTC no
  expone la cola ni la biblioteca de las apps.
- El volumen por app es un multiplicador del mezclador de Windows sobre el volumen interno de la
  app: el control de la app (por ejemplo, el deslizador propio de Spotify) no se mueve y Windows
  recuerda el nivel por aplicación. Aplica al dispositivo de salida predeterminado y requiere el
  helper nativo C# (con PowerShell la barra no se muestra). El micrófono no se controla.

## Desarrollo

`src/core` y `src/system/metrics.ts` son lógica pura; `src/sources/windows-helper-compiler.ts`
maneja arquitectura, candidatos y caché atómica; `src/sources` habla con Windows; `src/feed.ts` y
`src/system/feed.ts` manejan cada canal; `panel/` divide vista de música, sistema, gráficos y
ajustes. `?demo=1` (con `&theme=`, `&focus=`, `&split=0.4`, `&detail=`, `&view=settings`, `&gpu=off|integrated`,
`&cores=16`, `&music=empty`, `&system=off`) abre el panel con datos de ejemplo.

```sh
orca plugin test .
orca plugin validate .
node scripts/probar-windows.mjs
```

## Referencias

El diseño visual, los temas y la lectura genérica de GPU se inspiraron en proyectos de código
abierto con licencia MIT:

- [aamonnaig4/orca-plugins](https://github.com/aamonnaig4/orca-plugins) (`now-playing` y `activity-monitor`)
- [BautistaPessagno/orca-spotify](https://github.com/BautistaPessagno/orca-spotify)
- `surferhalo.opencode-theme` (paleta *OpenCode New Dark*)
