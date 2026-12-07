// Carga un histórico simulado de lecturas y entrena el detector con él.
//
// Para qué: el autodiagnóstico aprende sus umbrales del histórico del propio
// refrigerador, y uno recién instalado no tiene. Esto permite enseñarlo
// funcionando antes de tener días de datos reales.
//
// Lo que se simula es la **telemetría**, no los resultados: los umbrales se
// calculan con el mismo código y la misma estadística que con datos reales.
// Decirlo así en la presentación es parte de la respuesta.
//
// Uso:
//   npm run simular-historial                 6 h de lecturas + entrenamiento
//   npm run simular-historial -- --horas 24
//   npm run simular-historial -- --sin-entrenar
//   npm run simular-historial -- --deshacer   borra lo que cargó la última vez
//
// Para apuntar a Supabase en vez de a la base local:
//   DATABASE_URL="postgresql://…" npm run simular-historial
import pg from 'pg';
import { generarHistorial, POR_DEFECTO } from '../src/simulacion.js';
import { aprender, guardar, CLAVES_APRENDIBLES } from '../src/aprendizaje.js';

const args = process.argv.slice(2);
const bandera = (nombre) => args.includes(nombre);
const valor = (nombre, porDefecto) => {
  const i = args.indexOf(nombre);
  return i === -1 ? porDefecto : Number(args[i + 1]);
};

const HORAS = valor('--horas', POR_DEFECTO.horas);
const ENTRENAR = !bandera('--sin-entrenar');
const DESHACER = bandera('--deshacer');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Falta DATABASE_URL (en backend/.env o como variable de entorno).');
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: url,
  ssl: url.includes('localhost') ? false : { rejectUnauthorized: false },
  max: 2,
});

console.log(`Base: ${url.replace(/\/\/[^@]*@/, '//…@').split('?')[0]}\n`);

// La marca va en la base (`lecturas.simulado`, migración 03): así se borran
// exactamente estas y ninguna otra, y la web puede avisar que los umbrales no
// salieron solo de datos reales.
const cuantasSimuladas = async () => Number(
  (await pool.query('select count(*)::int as n from lecturas where simulado')).rows[0].n,
);

async function deshacer() {
  const { rowCount } = await pool.query('delete from lecturas where simulado');
  if (!rowCount) {
    console.error('No hay ninguna lectura simulada en esta base.');
    process.exit(1);
  }
  console.log(`Borradas ${rowCount} lecturas simuladas.`);
  console.log('Los umbrales aprendidos quedan como estaban: volvé a entrenar '
    + 'con `npm run entrenar -- --escribir` cuando tengas datos reales.');
}

async function cargar() {
  if (await cuantasSimuladas()) {
    console.error('Ya hay un histórico simulado cargado. Borralo primero:');
    console.error('  npm run simular-historial -- --deshacer\n');
    process.exit(1);
  }

  const hasta = Date.now();
  const lecturas = generarHistorial({ horas: HORAS, hasta });

  // De a 500 filas: una sola sentencia gigante no pasa por el límite de
  // parámetros de PostgreSQL (65535).
  const TAMANO = 500;
  for (let i = 0; i < lecturas.length; i += TAMANO) {
    const lote = lecturas.slice(i, i + TAMANO);
    const valores = [];
    const filas = lote.map((l, j) => {
      const b = j * 6;
      valores.push(l.gramos, l.botellas, l.temperatura, l.humedad, l.puerta_abierta, l.creado_en);
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, true)`;
    });
    await pool.query(
      `insert into lecturas (gramos, botellas, temperatura, humedad, puerta_abierta, creado_en, simulado)
       values ${filas.join(', ')}`,
      valores,
    );
    process.stdout.write(`\r  ${Math.min(i + TAMANO, lecturas.length)} / ${lecturas.length} lecturas`);
  }
  console.log('\n');

  console.log(`Cargadas ${lecturas.length} lecturas (${HORAS} h) hasta ahora mismo.`);
  console.log(`Para borrarlas: npm run simular-historial -- --deshacer\n`);

  if (!ENTRENAR) return;

  const { rows } = await pool.query(
    `select (to_jsonb(l) ->> 'gramos')::float as gramos,
            temperatura::float as temperatura, humedad::float as humedad,
            puerta_abierta, creado_en
       from lecturas l order by creado_en`,
  );
  const { parametros } = aprender(rows);
  await guardar((sql, params) => pool.query(sql, params), parametros);

  console.log('Umbrales aprendidos y guardados');
  console.log('-'.repeat(62));
  for (const clave of CLAVES_APRENDIBLES) {
    const p = parametros[clave];
    if (p) console.log(`  ${clave.padEnd(22)} ${String(p.valor).padStart(10)}   ${p.n ? `(${p.n} muestras)` : '(de diseño)'}`);
  }
  console.log('-'.repeat(62));
  console.log('\nSe ven en la web: Equipo → Autodiagnóstico.');
}

try {
  if (DESHACER) await deshacer();
  else await cargar();
} finally {
  await pool.end();
}
