// Pruebas de las migraciones que se aplican solas al arrancar.
//
// Lo que hay que demostrar es exactamente lo que justifica ejecutarlas sin
// intervención humana: que sobre una base vieja dejan el esquema nuevo, y que
// volver a ejecutarlas no rompe ni cambia nada.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { aplicarMigraciones, MIGRACIONES } from '../src/migraciones.js';

let db;
// PGlite ejecuta varias sentencias en una sola cadena con exec(), que es lo
// que hace query() de pg con el protocolo simple.
const ejecutar = (sql) => db.exec(sql);

const existeTabla = async (nombre) => (await db.query(
  'select 1 from information_schema.tables where table_name = $1', [nombre],
)).rows.length === 1;

const existeColumna = async (tabla, columna) => (await db.query(
  'select 1 from information_schema.columns where table_name = $1 and column_name = $2',
  [tabla, columna],
)).rows.length === 1;

before(async () => {
  // Solo el esquema base: la base tal como estaba antes de la migración 02.
  db = new PGlite();
  await db.exec(fs.readFileSync(new URL('../../sql/esquema.sql', import.meta.url), 'utf8'));
});
after(() => db.close());

test('el esquema base todavía no tiene lo nuevo', async () => {
  assert.equal(await existeColumna('lecturas', 'gramos'), false);
  assert.equal(await existeColumna('lecturas', 'simulado'), false);
  assert.equal(await existeTabla('productos'), false);
  assert.equal(await existeTabla('anomalias'), false);
});

test('aplicarlas deja el esquema completo', async () => {
  const { aplicadas, error } = await aplicarMigraciones(ejecutar);
  assert.equal(error, null);
  assert.equal(aplicadas.length, MIGRACIONES.length);

  assert.equal(await existeColumna('lecturas', 'gramos'), true);
  assert.equal(await existeColumna('lecturas', 'simulado'), true);
  assert.equal(await existeTabla('productos'), true);
  assert.equal(await existeTabla('anomalias'), true);
  assert.equal(await existeTabla('anomalias_modelo'), true);

  // Y el producto inicial queda cargado y activo
  const { rows } = await db.query('select nombre, activo from productos');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].activo, true);
});

test('volver a aplicarlas no cambia nada (son idempotentes)', async () => {
  // Esto es lo que permite ejecutarlas en cada arranque del servidor.
  await db.query("update productos set peso_unitario = 999 where activo");
  await db.query(
    "insert into lecturas (gramos, botellas, temperatura, humedad, puerta_abierta) values (1234.5, 3, 5, 60, false)",
  );

  const { error } = await aplicarMigraciones(ejecutar);
  assert.equal(error, null);

  // Ni pisa la configuración ya hecha...
  const { rows } = await db.query('select peso_unitario from productos where activo');
  assert.equal(Number(rows[0].peso_unitario), 999);
  // ...ni toca los datos guardados
  const lecturas = await db.query('select gramos from lecturas');
  assert.equal(lecturas.rows.length, 1);
  assert.equal(Number(lecturas.rows[0].gramos), 1234.5);
});

test('si falla no revienta: avisa y devuelve el error', async () => {
  const { aplicadas, error } = await aplicarMigraciones(() => {
    throw new Error('la base no responde');
  });
  assert.equal(aplicadas.length, 0);
  assert.equal(error.message, 'la base no responde');
});
