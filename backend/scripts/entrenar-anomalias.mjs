// Entrenamiento del detector de anomalías contra la base real.
//
// Uso:  cd backend && npm run entrenar
//       npm run entrenar -- --escribir     (guarda en anomalias_modelo)
//
// La estadística vive en src/aprendizaje.js, que está cubierto por pruebas y
// lo usa también el servidor de demostración. Acá solo se lee la base, se
// imprime el informe y, si se pide, se guarda.
import pg from 'pg';
import { aprender, guardar, CLAVES_APRENDIBLES } from '../src/aprendizaje.js';

const ESCRIBIR = process.argv.includes('--escribir');

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Falta DATABASE_URL. Ejecutar con: npm run entrenar');
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: url,
  ssl: url.includes('localhost') ? false : { rejectUnauthorized: false },
  max: 2,
});

const num = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');

async function main() {
  const { rows } = await pool.query(
    `select (to_jsonb(l) ->> 'gramos')::float as gramos,
            temperatura::float as temperatura, humedad::float as humedad,
            puerta_abierta, creado_en
       from lecturas l
      order by creado_en`,
  );

  if (!rows.length) {
    console.error('\nNo hay lecturas. Dejar el nodo funcionando un rato y volver a entrenar.\n');
    process.exit(1);
  }

  const { parametros, resumen } = aprender(rows);

  console.log(`
Lecturas en el histórico:      ${resumen.total}
Con gramos (firmware nuevo):   ${resumen.conGramos}
Con la puerta cerrada:         ${resumen.cerradas}

Lo observado en funcionamiento normal
  Rango de ventana (${20} lecturas):  mediana ${num(resumen.rangoMediana, 1)} g, p99,9 ${num(resumen.rangoP999, 1)} g
  Racha máxima de gramos idénticos: ${resumen.maxRachaPeso}
  Racha máxima de clima idéntico:   ${resumen.maxRachaClima}
  Pendiente de temperatura:         mediana ${num(resumen.pendienteMediana, 4)}, p99 ${num(resumen.pendienteP99, 4)} °C/min`);

  console.log('\nUmbrales aprendidos');
  console.log('-'.repeat(62));
  for (const [clave, { valor, n }] of Object.entries(parametros)) {
    console.log(`  ${clave.padEnd(22)} ${String(valor).padStart(10)}   ${n ? `(${n} muestras)` : '(de diseño)'}`);
  }
  console.log('-'.repeat(62));

  const faltan = CLAVES_APRENDIBLES.filter((c) => !(c in parametros));
  if (faltan.length) {
    console.log(`\nSin datos suficientes todavía para: ${faltan.join(', ')}.`);
    console.log('Esos usan el valor por defecto de src/anomalias.js, que es conservador.');
    console.log('Dejar el nodo funcionando más tiempo y volver a entrenar.');
  }

  if (!ESCRIBIR) {
    console.log('\nNada se guardó. Para guardarlo: npm run entrenar -- --escribir\n');
    return;
  }

  const n = await guardar((sql, params) => pool.query(sql, params), parametros);
  console.log(`\nGuardados ${n} umbrales en anomalias_modelo.\n`);
}

main()
  .catch((e) => { console.error('\nFalló el entrenamiento:', e.message, '\n'); process.exitCode = 1; })
  .finally(() => pool.end());
