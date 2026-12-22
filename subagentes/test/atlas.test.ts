import { assert, test } from 'orca/testing'
import { Atlas } from '../src/core/atlas.ts'

const atlas = new Atlas(
  [
    { id: 'r1', path: 'D:/PROYECTOS/tienda', name: 'Tienda' },
    { id: 'r2', path: 'D:\\PROYECTOS\\tienda-api', name: 'tienda-api' }
  ],
  [
    { id: 'r1::D:/PROYECTOS/tienda', key: 'wt2:uno', repoId: 'r1', path: 'D:/PROYECTOS/tienda' },
    { id: 'r1::C:/orca/tienda/pagos', key: 'wt2:dos', repoId: 'r1', path: 'C:/orca/tienda/pagos' }
  ]
)

test('un worktree es parte de su proyecto, aunque ya se haya borrado', () => {
  assert.deepEqual(atlas.locate('r1::D:/PROYECTOS/tienda'), { project: 'Tienda', workspace: '' })
  assert.deepEqual(atlas.locate('r1::C:/orca/tienda/pagos'), { project: 'Tienda', workspace: 'pagos' })
  assert.deepEqual(atlas.locate('r1::C:/orca/tienda/borrado'), { project: 'Tienda', workspace: 'borrado' })
})

test('ubica una carpeta por la ruta, sin confundir nombres parecidos', () => {
  assert.deepEqual(atlas.locate('d:\\proyectos\\Tienda\\src\\panel'), { project: 'Tienda', workspace: '' })
  assert.deepEqual(atlas.locate('D:\\PROYECTOS\\tienda-api'), { project: 'tienda-api', workspace: '' })
  assert.deepEqual(atlas.locate('C:\\orca\\tienda\\pagos\\src'), { project: 'Tienda', workspace: 'pagos' })
})

test('fuera de los proyectos de Orca usa lo que informe la fuente o el nombre de la carpeta', () => {
  assert.equal(atlas.locate('/home/yo/suelto').project, 'suelto')
  assert.equal(atlas.locate('folder:abc', 'Notas').project, 'Notas')
  assert.equal(new Atlas().locate('r9::D:\\x\\web').project, 'web')
})

test('nombra el proyecto por cualquier id de workspace', () => {
  const projects = atlas.projects()
  assert.equal(projects['wt2:dos'], 'Tienda')
  assert.equal(projects['r1::C:/orca/tienda/pagos'], 'Tienda')
  assert.equal(projects['r2'], 'tienda-api')
})
