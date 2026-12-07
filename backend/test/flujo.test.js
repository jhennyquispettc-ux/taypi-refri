// Prueba de punta a punta: la API real contra PostgreSQL en memoria (PGlite).
// Ejecutar: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { PGlite } from '@electric-sql/pglite';
import { usarAdaptador } from '../src/db.js';
import { configurarAuth, usarVerificador } from '../src/auth.js';
import { crearApp } from '../src/app.js';
import { reiniciarEstado, olvidarModelo } from '../src/anomalias.js';
import { aplicarMigraciones } from '../src/migraciones.js';

const config = {
  jwtSecret: 'secreto-de-prueba',
  googleClientId: 'cliente-de-prueba',
  deviceKey: 'clave-esp32',
  webOrigins: ['http://localhost:5173'],
};

let db, servidor, base;
const pg = () => db;

before(async () => {
  db = new PGlite();
  await db.exec(fs.readFileSync(new URL('../../sql/esquema.sql', import.meta.url), 'utf8'));
  // Las migraciones se aplican con el mismo código que usa el servidor al
  // arrancar: si se agrega una y se olvida registrarla, las pruebas lo ven.
  await aplicarMigraciones((sql) => db.exec(sql));
  usarAdaptador(db);
  configurarAuth(config);
  // Simula Google: el "credential" es el email
  usarVerificador(async (cred) => ({ sub: 'g-' + cred, email: cred, name: cred.split('@')[0], email_verified: true }));
  servidor = crearApp(config).listen(0);
  base = `http://localhost:${servidor.address().port}/api`;
});
after(() => servidor.close());

async function api(metodo, ruta, { token, body, device } = {}) {
  const r = await fetch(base + ruta, {
    method: metodo,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(device && { 'x-device-key': device }),
    },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
}
const esp = (ruta, body) => api('POST', '/dispositivo/' + ruta, { device: 'clave-esp32', body });
const login = async (email) => (await api('POST', '/auth/google', { body: { credential: email } })).data;
const vencerTurno = () => pg().query(`update turnos set expira_en = now() - interval '1 minute' where estado = 'pendiente'`);

let ana, beto, admin;

test('login con Google crea usuarios; el rol admin se asigna por SQL', async () => {
  ana = await login('ana@gmail.com');
  beto = await login('beto@gmail.com');
  const a = await login('admin@gmail.com');
  assert.equal(ana.usuario.rol, 'cliente');
  await pg().query(`update usuarios set rol = 'admin' where email = 'admin@gmail.com'`);
  admin = a;
  const yo = await api('GET', '/yo', { token: admin.token });
  assert.equal(yo.data.rol, 'admin');
});

test('rechaza token inválido, clave de dispositivo incorrecta y cliente en rutas admin', async () => {
  assert.equal((await api('GET', '/estado', { token: 'basura' })).status, 401);
  assert.equal((await api('POST', '/dispositivo/lectura', { device: 'mala', body: {} })).status, 401);
  assert.equal((await api('GET', '/admin/cuentas', { token: ana.token })).status, 403);
  const falso = jwt.sign({ sub: 9999 }, config.jwtSecret);
  assert.equal((await api('GET', '/yo', { token: falso })).status, 401);
});

test('lectura del ESP32 sin turno: LED rojo', async () => {
  const r = await esp('lectura', { botellas: 10, temperatura: 5.2, humedad: 60, puerta_abierta: false });
  assert.deepEqual(r.data, { turno: false, estado: 'libre', sin_usuario: false });
});

test('Ana pide turno: se crea su cuenta del día y Beto queda bloqueado', async () => {
  const r = await api('POST', '/turno', { token: ana.token });
  assert.equal(r.data.motivo, 'turno_asignado');
  assert.equal(r.data.segundos, 20);

  const b = await api('POST', '/turno', { token: beto.token });
  assert.equal(b.status, 409);
  assert.equal(b.data.motivo, 'ocupado');

  const e = await api('GET', '/estado', { token: ana.token });
  assert.equal(e.data.refrigerador.en_uso, true);
  assert.equal(e.data.mi_turno.estado, 'pendiente');
  assert.equal(e.data.cuenta_hoy.bebidas, 0);

  const l = await esp('lectura', { botellas: 10, temperatura: 5, humedad: 60, puerta_abierta: false });
  assert.equal(l.data.turno, true); // LED verde
});

test('Ana abre, saca 2 y cierra: su cuenta suma 2 y se libera', async () => {
  assert.equal((await esp('apertura', { botellas: 10 })).data.identificado, true);
  assert.equal((await esp('apertura', { botellas: 10 })).data.repetido, true); // reintento
  const c = await esp('cierre', { botellas: 8 });
  assert.deepEqual(c.data, { ok: true, sacadas: 2, identificado: true });
  assert.equal((await esp('cierre', { botellas: 8 })).data.ignorado, true); // reintento repetido

  const e = await api('GET', '/estado', { token: ana.token });
  assert.equal(e.data.cuenta_hoy.bebidas, 2);
  assert.equal(e.data.refrigerador.en_uso, false);
  assert.equal(e.data.mi_turno, null);
});

test('si no abre a tiempo el turno expira y otro puede pedirlo', async () => {
  await api('POST', '/turno', { token: beto.token });
  await vencerTurno();
  const r = await api('POST', '/turno', { token: ana.token });
  assert.equal(r.data.motivo, 'turno_asignado');
  await vencerTurno();
});

test('corte a los 2 min: cobra, sigue bloqueado y el cierre real cobra lo que falte', async () => {
  await api('POST', '/turno', { token: beto.token });
  await esp('apertura', { botellas: 8 });
  assert.equal((await esp('corte', { botellas: 7 })).data.sacadas, 1);

  const otra = await api('POST', '/turno', { token: ana.token });
  assert.equal(otra.data.motivo, 'ocupado');

  const c = await esp('cierre', { botellas: 5 });
  assert.equal(c.data.sacadas, 3);
  const e = await api('GET', '/estado', { token: beto.token });
  assert.equal(e.data.cuenta_hoy.bebidas, 3);
});

test('devolución resta de la cuenta sin bajar de 0', async () => {
  await api('POST', '/turno', { token: beto.token });
  await esp('apertura', { botellas: 5 });
  await esp('cierre', { botellas: 10 }); // devolvió 5 pero solo debía 3
  const e = await api('GET', '/estado', { token: beto.token });
  assert.equal(e.data.cuenta_hoy.bebidas, 0);
});

test('apertura sin turno se registra sin usuario', async () => {
  const a = await esp('apertura', { botellas: 10 });
  assert.equal(a.data.identificado, false);
  const l = await esp('lectura', { botellas: 9, temperatura: 5, humedad: 60, puerta_abierta: true });
  assert.equal(l.data.sin_usuario, true); // LED rojo parpadea
  await esp('cierre', { botellas: 9 });
  const h = await api('GET', '/admin/turnos', { token: admin.token });
  assert.equal(h.data[0].nombre, null);
  assert.equal(h.data[0].retiradas, 1);
});

test('admin repone: no crea cuenta', async () => {
  await api('POST', '/turno', { token: admin.token });
  await esp('apertura', { botellas: 9 });
  await esp('cierre', { botellas: 20 });
  const { rows } = await pg().query(`select count(*)::int n from cuentas c join usuarios u on u.id = c.usuario_id where u.rol = 'admin'`);
  assert.equal(rows[0].n, 0);
  const h = await api('GET', '/admin/turnos', { token: admin.token });
  assert.equal(h.data[0].retiradas, -11);
});

test('admin lista impagas, marca pagada y aparece en pagadas', async () => {
  const imp = await api('GET', '/admin/cuentas?pagada=false', { token: admin.token });
  assert.equal(imp.data.length, 1); // Ana con 2 (Beto quedó en 0)
  assert.equal(imp.data[0].email, 'ana@gmail.com');

  const p = await api('PATCH', `/admin/cuentas/${imp.data[0].id}`, { token: admin.token, body: { pagada: true } });
  assert.equal(p.data.pagada, true);
  assert.equal((await api('GET', '/admin/cuentas?pagada=false', { token: admin.token })).data.length, 0);
  assert.equal((await api('GET', '/admin/cuentas?pagada=true', { token: admin.token })).data.length, 1);
});

test('admin libera un turno trabado y obtiene las lecturas para las gráficas', async () => {
  await api('POST', '/turno', { token: ana.token });
  await esp('apertura', { botellas: 20 });
  assert.equal((await api('POST', '/admin/liberar', { token: admin.token })).data.ok, true);
  assert.equal((await api('GET', '/estado', { token: beto.token })).data.refrigerador.en_uso, false);

  const g = await api('GET', '/admin/lecturas?minutos=60', { token: admin.token });
  assert.ok(g.data.length >= 1);
  assert.ok('temperatura' in g.data[0] && 'botellas' in g.data[0]);
});

test('validación de datos del ESP32', async () => {
  assert.equal((await esp('cierre', { botellas: -1 })).status, 400);
  assert.equal((await esp('apertura', {})).status, 400);
});

// =====================================================================
// Migración 02: el peso del producto deja de estar quemado en el firmware
// =====================================================================
const productos = () => api('GET', '/admin/productos', { token: admin.token });
const activar = (id) => api('POST', `/admin/productos/${id}/activar`, { token: admin.token });
const anomaliasAbiertas = async () =>
  (await api('GET', '/admin/anomalias?abiertas=true', { token: admin.token })).data;
const leer = (campos) => esp('lectura', { temperatura: 8, humedad: 50, puerta_abierta: false, ...campos });

test('el conteo lo decide el producto configurado, no el firmware', async () => {
  // La migración dejó activo el producto con el que venía quemado config.py
  const coca = (await productos()).data.find((p) => p.activo);
  assert.equal(coca.peso_unitario, 362.04);

  // El nodo manda gramos. El "botellas" absurdo es a propósito: se ignora
  // mientras haya gramos y producto configurado.
  await leer({ gramos: 362.04 * 5, botellas: 99 });
  let est = (await api('GET', '/admin/estado', { token: admin.token })).data;
  assert.equal(est.lectura.botellas, 5);
  assert.equal(est.lectura.gramos, 1810.2);
  assert.equal(est.producto.nombre, coca.nombre);

  // Otro producto de otro peso: el mismo peso en la balanza da otro conteo,
  // y no hubo que reprogramar la placa.
  const nuevo = await api('POST', '/admin/productos', {
    token: admin.token,
    body: { nombre: 'Cerveza 1 L', peso_unitario: 1000, tolerancia_g: 40 },
  });
  assert.equal(nuevo.status, 201);
  await activar(nuevo.data.id);
  await leer({ gramos: 3000 });
  est = (await api('GET', '/admin/estado', { token: admin.token })).data;
  assert.equal(est.lectura.botellas, 3);
  assert.equal(est.producto.nombre, 'Cerveza 1 L');

  // Un solo producto activo a la vez: lo garantiza productos_un_activo
  assert.equal((await productos()).data.filter((p) => p.activo).length, 1);
});

test('el ayudante de pesado saca el peso unitario de la propia balanza', async () => {
  await leer({ gramos: 1810 });   // 5 unidades en el estante
  const cerveza = (await productos()).data.find((p) => p.nombre === 'Cerveza 1 L');
  const r = await api('POST', `/admin/productos/${cerveza.id}/pesar`, {
    token: admin.token, body: { unidades: 5 },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.peso_unitario, 362);
  assert.equal(r.data.medido_g, 1810);

  assert.equal((await api('POST', `/admin/productos/${cerveza.id}/pesar`, {
    token: admin.token, body: { unidades: 0 },
  })).status, 400);
});

test('la tara no se manda si el nodo no está por WebSocket', async () => {
  // Las pruebas hablan por HTTP, así que no hay nodo en el canal WebSocket.
  // La orden no se manda a ciegas: sin nodo no hay a quién dársela, y decirle
  // a quien administra que el cero se rehízo sin que nadie lo haya rehecho es
  // peor que no tener el botón.
  const r = await api('POST', '/admin/balanza/tara', { token: admin.token });
  assert.equal(r.status, 409);
  assert.match(r.data.error, /no está conectado/);
});

test('el autodiagnóstico ve que el peso no es múltiplo del producto', async () => {
  // Umbrales chicos para no necesitar 20 lecturas en la prueba
  await pg().query(
    `insert into anomalias_modelo (clave, valor, n_muestras)
     values ('ventana_estable', 3, 0), ('ruido_sigma_g', 1, 0), ('k_sigma', 2, 0)
     on conflict (clave) do update set valor = excluded.valor`,
  );
  olvidarModelo();

  const jugo = await api('POST', '/admin/productos', {
    token: admin.token, body: { nombre: 'Jugo 2 L', peso_unitario: 2000, tolerancia_g: 50 },
  });
  await activar(jugo.data.id);

  // No existe medio jugo: 900 g sobre un producto de 2000 g no tiene explicación
  reiniciarEstado();
  for (let i = 0; i < 3; i++) await leer({ gramos: 900 });
  const a = (await anomaliasAbiertas()).find((x) => x.tipo === 'peso_fuera_de_multiplo');
  assert.ok(a, 'debería haberse abierto la anomalía');
  assert.equal(a.severidad, 'grave');

  // Vuelve a ser múltiplo exacto: se cierra sola, nadie la cierra a mano
  reiniciarEstado();
  for (let i = 0; i < 3; i++) await leer({ gramos: 4000 });
  assert.ok(!(await anomaliasAbiertas()).find((x) => x.tipo === 'peso_fuera_de_multiplo'));
});

test('el autodiagnóstico ve un sensor de peso pegado', async () => {
  await pg().query(
    `insert into anomalias_modelo (clave, valor) values ('n_pegado', 3)
     on conflict (clave) do update set valor = 3`,
  );
  olvidarModelo();
  reiniciarEstado();

  // Una celda de carga sana nunca repite el mismo valor exacto
  for (let i = 0; i < 3; i++) await leer({ gramos: 4000 });
  assert.ok((await anomaliasAbiertas()).find((x) => x.tipo === 'sensor_pegado'));

  // Al moverse otra vez, deja de estar pegado
  await leer({ gramos: 4012 });
  assert.ok(!(await anomaliasAbiertas()).find((x) => x.tipo === 'sensor_pegado'));
});

test('una apertura sin turno queda anotada como anomalía de seguridad', async () => {
  await api('POST', '/admin/liberar', { token: admin.token });
  await pg().query(`update anomalias set resuelta_en = now() where resuelta_en is null`);

  await esp('apertura', { gramos: 4000 });
  const a = (await anomaliasAbiertas()).find((x) => x.tipo === 'apertura_sin_turno');
  assert.ok(a);
  assert.equal(a.severidad, 'grave');

  // Al cerrarse la puerta, el incidente ya no está en curso
  await esp('cierre', { gramos: 4000 });
  assert.ok(!(await anomaliasAbiertas()).find((x) => x.tipo === 'apertura_sin_turno'));
});

test('lecturas muy juntas no inventan una alarma de temperatura', async () => {
  // La pendiente se mide por mínimos cuadrados. Si llegan muchas lecturas en
  // un instante (una reconexión, una ráfaga de reenvíos), el intervalo es casi
  // cero y la pendiente se dispara. Eso abriría una alarma falsa, que es
  // exactamente lo contrario de para lo que existe este detector.
  reiniciarEstado();
  await pg().query(`update anomalias set resuelta_en = now() where resuelta_en is null`);

  for (let i = 0; i < 30; i++) {
    await leer({ gramos: 4000, temperatura: 8 + i * 0.5, humedad: 50 });
  }
  const falsa = (await anomaliasAbiertas()).find((x) => x.tipo === 'temperatura_subiendo');
  assert.ok(!falsa, 'no debe abrirse sin un intervalo de tiempo real de por medio');
});

test('el admin puede cerrar a mano una anomalía revisada', async () => {
  await pg().query(
    `insert into anomalias (tipo, severidad, detalle) values ('prueba_manual', 'aviso', 'de prueba')`,
  );
  const a = (await anomaliasAbiertas()).find((x) => x.tipo === 'prueba_manual');
  assert.ok(a);
  assert.equal((await api('POST', `/admin/anomalias/${a.id}/resolver`, { token: admin.token })).data.ok, true);
  assert.ok(!(await anomaliasAbiertas()).find((x) => x.tipo === 'prueba_manual'));
});

test('el modelo avisa cuántas lecturas del histórico son simuladas', async () => {
  // Un umbral que parece medido y no lo es engaña más que no tenerlo, así que
  // la API tiene que poder decirlo y la web mostrarlo.
  const vacio = (await api('GET', '/admin/anomalias/modelo', { token: admin.token })).data;
  assert.ok(Array.isArray(vacio.umbrales));
  assert.equal(vacio.simuladas, 0);

  await pg().query(
    `insert into lecturas (gramos, botellas, temperatura, humedad, puerta_abierta, simulado)
     values (4000, 11, 5, 60, false, true), (4001, 11, 5, 60, false, true)`,
  );
  const con = (await api('GET', '/admin/anomalias/modelo', { token: admin.token })).data;
  assert.equal(con.simuladas, 2);

  await pg().query('delete from lecturas where simulado');
});
