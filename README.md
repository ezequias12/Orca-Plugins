# Orca Plugins

Plugins para [Orca](https://github.com/stablyai/orca), el IDE para trabajar con varios agentes a la
vez. Cada carpeta es un plugin independiente, con su propio README.

| Plugin | Qué hace |
| --- | --- |
| [Subagentes](#subagentes) | Visualizador de orquestación: qué agente lanzó a cuál, en vivo y por proyecto |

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

## Instalar

Necesita Orca 1.4.246 o posterior. No hay que compilar ni instalar dependencias.

```sh
git clone https://github.com/ezequias12/Orca-Plugins.git
cd Orca-Plugins
orca plugin dev load ./subagentes
```

Orca muestra el acceso que pide el plugin y el comando con `--approve` para aceptarlo. Para
actualizar alcanza con `git pull`: Orca recarga el plugin y solo vuelve a preguntar si cambia el
acceso.

## Agregar un plugin

1. Crear su carpeta en la raíz, con `orca-plugin.json`, tests y README.
2. Guardar las capturas en `docs/<plugin>/`, con datos de ejemplo.
3. Sumarlo a la tabla y darle una sección en este README.
4. Comprobarlo con `orca plugin validate ./<plugin>` y `orca plugin test ./<plugin>`.
