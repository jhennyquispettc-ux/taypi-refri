// Migraciones que se aplican solas al arrancar.
//
// Por qué acá y no a mano en el SQL Editor de Supabase: el backend se publica
// en Render y la base está en Supabase, así que un despliegue y una migración
// eran dos pasos separados que había que acordarse de hacer en orden. Si el
// backend subía primero, el código nuevo corría contra el esquema viejo.
//
// Se puede hacer así porque la migración 02 es **aditiva e idempotente**:
// todo es `add column if not exists` / `create ... if not exists`, no borra ni
// renombra nada, y volver a ejecutarla no cambia nada. Una migración que
// destruyera datos no debería correr sola nunca.
//
// Si falla, se avisa y el servidor arranca igual: el código ya está escrito
// para funcionar sin la migración (ver `turnos.guardarLectura`). Vale más un
// refrigerador que funciona sin autodiagnóstico que uno que no arranca.
import fs from 'node:fs';
import { query } from './db.js';

// El orden importa. Para agregar otra, se agrega al final y no se tocan las
// anteriores: cada una tiene que poder ejecutarse sobre una base que ya la
// tiene aplicada.
export const MIGRACIONES = [
  'migracion_02_productos_anomalias.sql',
  'migracion_03_lecturas_simuladas.sql',
];

function leer(nombre) {
  // Se resuelve desde este archivo, no desde el directorio de trabajo: en
  // Render el proceso arranca dentro de backend/ y `sql/` está al lado.
  return fs.readFileSync(new URL(`../../sql/${nombre}`, import.meta.url), 'utf8');
}

// `ejecutar` se inyecta en las pruebas; en producción es query() de db.js.
export async function aplicarMigraciones(ejecutar = query) {
  const aplicadas = [];
  for (const nombre of MIGRACIONES) {
    try {
      await ejecutar(leer(nombre));
      aplicadas.push(nombre);
    } catch (e) {
      console.error(`No se pudo aplicar ${nombre}: ${e.message}`);
      console.error('El servidor sigue, pero sin productos ni autodiagnóstico. '
        + 'Ejecutá el archivo a mano en el SQL Editor de Supabase.');
      return { aplicadas, error: e };
    }
  }
  console.log(`Esquema al día (${aplicadas.length} migración/es verificada/s).`);
  return { aplicadas, error: null };
}
