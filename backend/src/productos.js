// El producto que está sobre la balanza.
//
// El peso unitario es una regla de negocio, así que vive en la base de datos
// y no en firmware/config.py. La calibración de la celda (OFFSET, ESCALA) se
// queda en el ESP32 porque es física del sensor, no del negocio.
//
// Se consulta en cada lectura (una por segundo), así que se guarda en memoria
// por unos segundos y se invalida en cuanto se cambia el producto.
import { query, transaccion } from './db.js';

const VIGENCIA_MS = 5000;

let cache;          // undefined = nunca leído; null = no hay producto activo
let leidoEn = 0;

export function olvidarProductoActivo() {
  cache = undefined;
  leidoEn = 0;
}

// Devuelve el producto activo, o null si no hay.
//
// Nunca lanza: si la migración 02 todavía no se ejecutó en Supabase, la tabla
// no existe y el sistema sigue funcionando con el conteo que manda el nodo.
// Esto es a propósito: desplegar el backend no debe dejar el refrigerador
// inservible por una migración pendiente.
export async function productoActivo() {
  if (cache !== undefined && Date.now() - leidoEn < VIGENCIA_MS) return cache;
  try {
    const { rows } = await query(
      `select id, nombre, peso_unitario::float, tolerancia_g::float
         from productos where activo limit 1`,
    );
    cache = rows[0] ?? null;
  } catch {
    cache = null;   // tabla ausente o base caída: se usa el respaldo del nodo
  }
  leidoEn = Date.now();
  return cache;
}

// gramos -> unidades. El redondeo al entero absorbe el ruido de unos pocos
// gramos: media botella no existe.
export function contar(gramos, producto) {
  if (gramos === null || gramos === undefined || !Number.isFinite(gramos)) return null;
  if (!producto) return null;
  return Math.max(0, Math.round(gramos / producto.peso_unitario));
}

// Cuánto se aleja la medición del múltiplo más cercano del peso unitario.
//
// Es la prueba de realidad de la configuración: si crece, o el producto
// configurado no es el que está en la balanza, o la balanza se desvió.
// Sobre este número se apoya la detección de deriva.
export function sobrante(gramos, producto) {
  const n = contar(gramos, producto);
  if (n === null) return null;
  return gramos - n * producto.peso_unitario;
}

// El conteo que vale: el calculado con el producto configurado. Si no hay
// producto (o no hay gramos), se usa el que calculó el nodo con su peso de
// respaldo, que es exactamente el comportamiento anterior a este cambio.
export async function resolverConteo(gramos, botellasDelNodo) {
  const producto = await productoActivo();
  const contadas = contar(gramos, producto);
  return { botellas: contadas ?? botellasDelNodo ?? null, producto };
}

// ---------------------------------------------------------------------------
// Consultas para la pantalla de configuración
// ---------------------------------------------------------------------------

export async function listarProductos() {
  const { rows } = await query(
    `select id, nombre, peso_unitario::float, tolerancia_g::float, activo, creado_en
       from productos order by activo desc, nombre`,
  );
  return rows;
}

export async function crearProducto({ nombre, peso_unitario, tolerancia_g }) {
  const { rows } = await query(
    `insert into productos (nombre, peso_unitario, tolerancia_g) values ($1, $2, $3)
     returning id, nombre, peso_unitario::float, tolerancia_g::float, activo`,
    [nombre, peso_unitario, tolerancia_g],
  );
  return rows[0];
}

export async function editarProducto(id, { nombre, peso_unitario, tolerancia_g }) {
  const { rows } = await query(
    `update productos set nombre = coalesce($2, nombre),
            peso_unitario = coalesce($3, peso_unitario),
            tolerancia_g  = coalesce($4, tolerancia_g)
      where id = $1
     returning id, nombre, peso_unitario::float, tolerancia_g::float, activo`,
    [id, nombre ?? null, peso_unitario ?? null, tolerancia_g ?? null],
  );
  olvidarProductoActivo();
  return rows[0] ?? null;
}

// Activar es dos pasos en una transacción: el índice productos_un_activo
// rechaza dos activos a la vez, así que primero se apagan todos.
export async function activarProducto(id) {
  const fila = await transaccion(async (db) => {
    await db.query(`update productos set activo = false where activo`);
    const { rows } = await db.query(
      `update productos set activo = true where id = $1
       returning id, nombre, peso_unitario::float, tolerancia_g::float, activo`,
      [id],
    );
    return rows[0] ?? null;
  });
  olvidarProductoActivo();
  return fila;
}

export async function borrarProducto(id) {
  const { rows } = await query(
    `delete from productos where id = $1 and not activo returning id`,
    [id],
  );
  olvidarProductoActivo();
  return rows.length > 0;
}
