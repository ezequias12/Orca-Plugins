# Subagentes

Panel lateral de Orca. Arriba, los chats abiertos del proyecto actual con los subagentes que tienen
corriendo, o el lugar vacío donde va a aparecer el próximo. Después, los chats de los otros proyectos.
Abajo, el historial por proyecto y conversación, con cuánto tardó cada subagente y qué informó.

## Instalar

Copiar esta carpeta a la máquina y, desde la carpeta que la contiene:

```sh
orca plugin dev load ./subagentes
```

Orca muestra el acceso que pide y el comando con `--approve` para aceptarlo. También se puede desde
Settings → Plugins → Development folders. Necesita Orca 1.4.246 o posterior. No hay que compilar ni
instalar dependencias.

## Qué lee y qué no hace

| Fuente | Cómo |
| --- | --- |
| Workers de `orca orchestration` | `worker-list`, `worker-show`, `run-list`, `task-list`, `dispatch-show` y `agent list`/`read` del CLI de Orca |
| Chats y terminales abiertos, y sus proyectos | `agent list`, `repo list` y `worktree list` del CLI de Orca |
| Subagentes nativos de Claude Code | `~/.claude/projects/*/*/subagents/`, y de la conversación su título y a qué chat de Orca pertenece |
| Proyecto enfocado | El aviso `workspace.changed` de Orca |

- No usa la red, no modifica esos datos y no intercepta a los agentes.
- `storage:own`: guarda en su propia carpeta los workers de Orca ya terminados, con un extracto del
  prompt y del resultado, y el título de los chats que los lanzaron, para no volver a consultarlos.
- `workspace:read`: le dice qué workspace tenés enfocado, para mostrar ese proyecto primero. El
  permiso de Orca también abarca ramas, rutas y terminales; el plugin solo usa el id y el nombre.
- Solo lee mientras el panel está abierto.
- Orca avisa que un plugin con worker corre con los permisos de tu usuario: es así para todos los de
  este tipo. El código que accede a la máquina está en `src/sources/`.

## Límites

- Los subagentes internos de otros agentes (Codex, OpenCode, etc.) no aparecen, salvo que se lancen
  como workers de Orca.
- El formato de los archivos de Claude no es una API pública: puede cambiar con una versión nueva. Si
  no se reconoce a qué chat pertenece una conversación, aparece aparte, con su propio título.
- Un chat que se cerró sin que el panel llegara a ver su título figura como "Chat de Claude" (o el
  agente que sea).
- De un subagente de Claude se sabe que terminó, no si le fue bien. Si pasa 15 minutos sin escribir,
  figura "Sin señal".
- Historial: 30 días de Claude y los últimos 100 workers de Orca; hasta 150 en total.

## Desarrollo

`src/core` y `panel/view.ts` son lógica pura, `src/sources` lee cada fuente, `src/feed.ts` decide
cuándo leer y `panel/panel.ts` dibuja. `src/core/snapshot.ts` cruza las fuentes: une cada subagente
con su chat y cada chat con su proyecto.

```sh
orca plugin test .
orca plugin validate .
```
