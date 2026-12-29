# Orca Plugins

Plugins para [Orca](https://github.com/stablyai/orca), el IDE para trabajar con varios agentes a la
vez. Cada carpeta es un plugin independiente, con su propio README.

| Plugin | Qué hace |
| --- | --- |
| [Subagentes](#subagentes) | Visualizador de orquestación: qué agente lanzó a cuál, en vivo y por proyecto |
| [Centro de Control](#centro-de-control) | Reproductor de Windows (SMTC) y monitor de recursos (CPU, RAM, GPU, red, disco y procesos) con 5 temas |

## Subagentes

Un panel lateral que muestra cada chat abierto con los subagentes que lanza. El orquestador está
siempre a la vista, con un lugar reservado para el próximo subagente.

<img src="docs/subagentes/recorrido.gif" width="400" alt="El orquestador espera, lanza dos subagentes que ocupan el lugar vacío y, al terminar, pasan al historial">

| Esperando | En vivo | Historial |
| --- | --- | --- |
| <img src="docs/subagentes/espera.png" width="270" alt="Orquestador del proyecto actual con el lugar vacío que dice Esperando subagentes"> | <img src="docs/subagentes/en-vivo.png" width="270" alt="Dos subagentes corriendo bajo su orquestador, uno de ellos esperando a la persona"> | <img src="docs/subagentes/historial.png" width="270" alt="Historial agrupado por proyecto y conversación, con el detalle de un subagente abierto"> |

- **Proyecto actual primero.** Sigue al workspace que tenés enfocado; los demás van aparte.
- **En vivo.** Qué está haciendo cada subagente, para qué se lanzó, con qué modelo y hace cuánto.
- **Historial ordenado.** Por proyecto y conversación, con duración, resultado y filtro por
  proveedor. Los worktrees de un repositorio cuentan como un solo proyecto.
- **Varios proveedores.** Workers de Orca con cualquier agente y subagentes internos de Claude Code.
- **Solo lectura.** No usa la red ni modifica nada de lo que lee.

Toma los colores del tema de Orca, claro u oscuro
([captura en claro](docs/subagentes/claro.png)). Qué lee, qué permisos pide y sus límites están en
[su README](subagentes/README.md).

Las capturas usan datos de ejemplo.

## Centro de Control

Un panel lateral y dos ítems independientes en la barra de estado para controlar lo que suena en
Windows (**SMTC**) y monitorear recursos del equipo en tiempo real, con 5 temas (*macOS Oscuro*,
*macOS Claro*, *Vercel*, *OpenCode* y *Orca*). Carpeta: `now-playing/`.

| macOS Oscuro | macOS Claro | Vercel | OpenCode |
| --- | --- | --- | --- |
| <img src="docs/now-playing/macos-oscuro.png" width="200" alt="Centro de Control en macOS Oscuro"> | <img src="docs/now-playing/macos-claro.png" width="200" alt="Centro de Control en macOS Claro"> | <img src="docs/now-playing/vercel.png" width="200" alt="Centro de Control en Vercel"> | <img src="docs/now-playing/opencode.png" width="200" alt="Centro de Control en OpenCode"> |

| Música grande | Detalle de CPU | Ajustes |
| --- | --- | --- |
| <img src="docs/now-playing/musica-grande.png" width="240" alt="Reproductor grande con controles completos y sistema compacto"> | <img src="docs/now-playing/detalle-cpu.png" width="240" alt="Vista detallada de CPU con barras por núcleo"> | <img src="docs/now-playing/ajustes.png" width="240" alt="Hoja de ajustes con selector visual de 5 temas"> |

- **Tamaños que se compensan.** Música y sistema alternan entre compacto y detallado (por defecto
  música compacta con controles a la derecha y sistema completo; en música grande la tapa crece y el
  monitor compacto aprovecha el resto con gráficos). Tocar una tarjeta abre su vista detallada.
- **Cualquier app de Windows.** Spotify, YouTube Music, navegadores, VLC, Apple Music y cualquier
  app compatible con SMTC, con aleatorio, repetir, selector de sesión y lista «Escuchado recién».
- **Monitor nativo y liviano.** CPU por núcleo a todo el ancho (incluidas CPUs de 12+ núcleos),
  memoria, GPU NVIDIA (`nvml.dll`) o vía genérica WDDM (`DXGI + D3DKMT + PDH` para Intel/AMD/Adreno,
  con memoria compartida en integradas), red, disco y top procesos usando un único helper C#
  compartido (~39,6 MB priv. planos con NVML / ~25,3 MB con GPU genérica y ~0,1% CPU total a 1 s;
  se apaga solo cuando no hace falta y tiene respaldo PowerShell útil). Preparado para Windows 11
  ARM64 (probado en x64 y con simulación; pendiente de ejecución en hardware ARM64 real).
- **Sin red ni credenciales.** Solo pide `storage:own` para guardar preferencias; sin dependencias
  npm.

Detalles, permisos, límites y créditos en [su README](now-playing/README.md). Las capturas usan
datos de ejemplo.

## Instalar

Necesita Orca 1.4.300 o posterior (`subagentes` funciona desde 1.4.246). No hay que compilar ni instalar dependencias.

```sh
git clone https://github.com/ezequias12/Orca-Plugins.git
cd Orca-Plugins
orca plugin dev load ./subagentes
orca plugin dev load ./now-playing
```

Orca muestra el acceso que pide el plugin y el comando con `--approve` para aceptarlo. Para
actualizar alcanza con `git pull`: Orca recarga el plugin y solo vuelve a preguntar si cambia el
acceso.

## Agregar un plugin

1. Crear su carpeta en la raíz, con `orca-plugin.json`, tests y README.
2. Guardar las capturas en `docs/<plugin>/`, con datos de ejemplo.
3. Sumarlo a la tabla y darle una sección en este README.
4. Comprobarlo con `orca plugin validate ./<plugin>` y `orca plugin test ./<plugin>`.
