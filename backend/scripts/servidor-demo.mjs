// =====================================================================
// Servidor de demostración: la API real contra PostgreSQL en memoria
//
// Uso:  cd backend && npm run demo
//
// PARA QUÉ SIRVE
// Permite mostrar el sistema completo sin Supabase, sin Render y sin el
// ESP32: la misma API, el mismo esquema y la misma lógica, pero con la base
// dentro del proceso (PGlite) y datos sembrados. Si en la exposición se cae
// internet o el plan gratuito de Render está dormido, esto sigue andando.
//
// Nada de lo que pasa acá toca la base real: al cerrar, desaparece.
//
// El login con Google se reemplaza por un verificador falso, y además se
// imprime un token de administrador listo para usar.
// =====================================================================
import fs from 'node:fs';
import jwt from 'jsonwebtoken';
import { PGlite } from '@electric-sql/pglite';
import { usarAdaptador } from '../src/db.js';
import { configurarAuth, usarVerificador } from '../src/auth.js';
import { crearApp } from '../src/app.js';
import { montarWebSocket } from '../src/ws.js';
import { aprender, guardar } from '../src/aprendizaje.js';
import { aplicarMigraciones } from '../src/migraciones.js';
import { generarHistorial } from '../src/simulacion.js';

const config = {
  puerto: Number(process.env.PORT ?? 3000),
  jwtSecret: 'demostracion-taypi-refri',
  googleClientId: 'demostracion',
  deviceKey: process.env.DEVICE_KEY ?? 'clave-esp32-demo',
  webOrigins: ['http://localhost:5173', 'http://127.0.0.1:5173'],
};

const sql = (nombre) => fs.readFileSync(new URL(`../../sql/${nombre}`, import.meta.url), 'utf8');

const db = new PGlite();
await db.exec(sql('esquema.sql'));
await aplicarMigraciones((texto) => db.exec(texto));
usarAdaptador(db);
configurarAuth(config);
// En la demostración cualquier correo entra, y el primero es administrador
usarVerificador(async (credential) => ({
  sub: 'demo-' + credential,
  email: credential,
  name: credential.split('@')[0],
  email_verified: true,
}));

// --- Datos sembrados --------------------------------------------------
// El google_sub tiene que coincidir con lo que devuelve el verificador falso
// ('demo-' + el correo). Si no, entrar con ese correo intentaría crear un
// usuario nuevo con un email que ya existe, y reventaría por clave duplicada.
const { rows: admins } = await db.query(
  `insert into usuarios (google_sub, email, nombre, rol)
   values ('demo-admin@taypirefri.demo', 'admin@taypirefri.demo', 'Administración Taypi Uta', 'admin')
   returning id`,
);
const idAdmin = admins[0].id;

await db.query(
  `insert into usuarios (google_sub, email, nombre) values
     ('demo-ana@ejemplo.com', 'ana@ejemplo.com', 'Ana Quispe'),
     ('demo-luis@ejemplo.com', 'luis@ejemplo.com', 'Luis Mamani')`,
);

// Dos productos: el activo y uno más para poder cambiar en vivo
await db.query(
  `insert into productos (nombre, peso_unitario, tolerancia_g) values
     ('Cerveza 1 L (vidrio)', 1040.00, 45),
     ('Jugo 500 ml', 545.00, 25)`,
);

// Una hora de lecturas con el mismo generador que usa `npm run
// simular-historial`, para que el entrenamiento tenga de dónde aprender.
// Van marcadas como simuladas, que es lo que son: así la pantalla de
// autodiagnóstico avisa que los umbrales no están medidos sobre un equipo
// real, igual que lo haría en producción.
const lecturas = generarHistorial({ horas: 1 });
for (let i = 0; i < lecturas.length; i += 500) {
  // Los $n se vuelven a numerar en cada lote: si no, el segundo lote pediría
  // parámetros que no se le pasan.
  const valores = [];
  const filas = lecturas.slice(i, i + 500).map((l, j) => {
    const b = j * 6;
    valores.push(l.gramos, l.botellas, l.temperatura, l.humedad, l.puerta_abierta, l.creado_en);
    return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, true)`;
  });
  await db.query(
    `insert into lecturas (gramos, botellas, temperatura, humedad, puerta_abierta, creado_en, simulado)
     values ${filas.join(',')}`,
    valores,
  );
}

// Un uso cerrado, para que la pantalla de cuentas no esté vacía
await db.query(
  `insert into cuentas (usuario_id, fecha, bebidas)
   select id, (now() at time zone 'America/La_Paz')::date, 2
     from usuarios where email = 'ana@ejemplo.com'`,
);

// Se entrena el detector con las lecturas recién sembradas, exactamente igual
// que haría `npm run entrenar --escribir` contra la base real. Así la demo
// muestra umbrales aprendidos de datos, no valores escritos a mano.
const { rows: historico } = await db.query(
  `select gramos::float as gramos, temperatura::float as temperatura,
          humedad::float as humedad, puerta_abierta, creado_en
     from lecturas order by creado_en`,
);
const { parametros, resumen } = aprender(historico);
const guardados = await guardar((sql, params) => db.query(sql, params), parametros);

const servidor = crearApp(config).listen(config.puerto, () => {
  const token = jwt.sign({ sub: idAdmin }, config.jwtSecret, { expiresIn: '7d' });
  console.log(`
Servidor de demostración en http://localhost:${config.puerto}
Base PostgreSQL en memoria: ${resumen.total} lecturas sembradas, 3 usuarios, 2 productos.
Detector entrenado con esas lecturas: ${guardados} umbrales.
  ruido de la balanza: ${parametros.ruido_sigma_g?.valor ?? '—'} g   k: ${parametros.k_sigma?.valor ?? '—'}

Para entrar sin pasar por Google, pegá esto en la consola del navegador
(F12) con la web abierta en http://localhost:5173 y recargá:

localStorage.setItem('taypi_token', ${JSON.stringify(token)});
localStorage.setItem('taypi_usuario', '{"id":${idAdmin},"email":"admin@taypirefri.demo","nombre":"Administración Taypi Uta","rol":"admin","foto_url":null}');

Para simular el nodo, en otra terminal:
  DEVICE_KEY=${config.deviceKey} node scripts/simular-ws.mjs
`);
});
montarWebSocket(servidor, config);
