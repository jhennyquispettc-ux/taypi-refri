// Pruebas del histórico simulado.
//
// Un generador de datos para una demostración es peligroso justamente porque
// nadie lo mira: si mete rarezas, el entrenamiento aprende umbrales anchos y
// el detector queda ciego. Acá se comprueban las dos cosas que importan:
//
//   1. que el entrenamiento recupere de estas lecturas el ruido que se les
//      puso (o sea, que el histórico sea estadísticamente coherente), y
//   2. que al pasar ese mismo histórico por el detector no se abra ninguna
//      anomalía: lo simulado es un refrigerador **sano**.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { usarAdaptador } from '../src/db.js';
import { generarHistorial, POR_DEFECTO } from '../src/simulacion.js';
import { aprender, guardar } from '../src/aprendizaje.js';
import { aplicarMigraciones } from '../src/migraciones.js';
import { revisar, olvidarModelo, reiniciarEstado, listarAnomalias } from '../src/anomalias.js';

// Momento fijo: con la semilla fija, el histórico es siempre el mismo.
const HASTA = Date.UTC(2026, 11, 7, 12, 0, 0);
const PRODUCTO = { id: 1, nombre: 'Coca-Cola 300 ml (vidrio)', peso_unitario: POR_DEFECTO.pesoUnitario, tolerancia_g: 30 };

let db;
let lecturas;

before(async () => {
  db = new PGlite();
  await db.exec(fs.readFileSync(new URL('../../sql/esquema.sql', import.meta.url), 'utf8'));
  await aplicarMigraciones((sql) => db.exec(sql));
  usarAdaptador(db);
  lecturas = generarHistorial({ horas: 1, hasta: HASTA });
});
after(async () => { usarAdaptador(null); await db.close(); });

test('genera una lectura por segundo, en orden y hacia atrás desde el final', () => {
  assert.equal(lecturas.length, 3600);
  assert.equal(lecturas.at(-1).creado_en.getTime(), HASTA - 1000);
  for (let i = 1; i < lecturas.length; i++) {
    assert.ok(lecturas[i].creado_en > lecturas[i - 1].creado_en);
  }
});

test('es determinista: la misma semilla da el mismo histórico', () => {
  const otra = generarHistorial({ horas: 1, hasta: HASTA });
  assert.deepEqual(otra[1234], lecturas[1234]);
  const distinta = generarHistorial({ horas: 1, hasta: HASTA, semilla: 99 });
  assert.notDeepEqual(distinta[1234], lecturas[1234]);
});

test('se abre y se cierra la puerta, y las botellas bajan', () => {
  const aperturas = lecturas.filter((l) => l.puerta_abierta).length;
  assert.ok(aperturas > 30 && aperturas < 400, `${aperturas} lecturas con la puerta abierta`);
  const distintos = new Set(lecturas.map((l) => l.botellas));
  assert.ok(distintos.size >= 3, `solo ${distintos.size} conteos distintos en una hora`);
});

test('el peso simulado es siempre un múltiplo del producto, salvo ruido', () => {
  // Es lo que debe ver el detector: nada de pesos "imposibles" con la puerta
  // cerrada. El margen es el ruido, no la tolerancia del producto.
  for (const l of lecturas.filter((x) => !x.puerta_abierta)) {
    const sobra = l.gramos - Math.round(l.gramos / PRODUCTO.peso_unitario) * PRODUCTO.peso_unitario;
    assert.ok(Math.abs(sobra) <= POR_DEFECTO.ruidoG + 0.1, `sobran ${sobra.toFixed(1)} g`);
  }
});

test('el entrenamiento recupera el ruido que se le puso', () => {
  // El ruido es uniforme en ±2 g, o sea sigma real = 2/raíz(3) = 1.15 g.
  const { parametros, resumen } = aprender(lecturas);
  const sigma = parametros.ruido_sigma_g.valor;
  assert.ok(sigma > 0.7 && sigma < 1.8, `estimó ${sigma} g para un ruido real de 1.15 g`);
  assert.ok(parametros.k_sigma.valor >= 3);
  // Ninguna repetición larga: la celda simulada nunca se "pega"
  assert.ok(resumen.maxRachaPeso < 10, `${resumen.maxRachaPeso} gramos idénticos seguidos`);
  // La temperatura oscila con el compresor, no se dispara
  assert.ok(parametros.pendiente_temp_max.valor < 0.5, `${parametros.pendiente_temp_max.valor} °C/min`);
});

test('el detector no encuentra NADA en el histórico simulado', async () => {
  // La prueba que de verdad importa: si esto fallara, estaríamos entrenando
  // al detector con un refrigerador enfermo y llamándolo normal.
  const { parametros } = aprender(lecturas);
  await guardar((sql, params) => db.query(sql, params), parametros);
  olvidarModelo();
  reiniciarEstado();

  for (const l of lecturas) await revisar(l, PRODUCTO);

  const abiertas = await listarAnomalias({ abiertas: true });
  assert.deepEqual(abiertas.map((a) => a.tipo), [], 'el histórico simulado tiene que ser sano');
});
