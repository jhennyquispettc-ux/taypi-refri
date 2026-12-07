// Endpoints del administrador (dashboard, cuentas, productos y autodiagnóstico)
import { Router } from 'express';
import { autenticar, soloAdmin } from '../auth.js';
import { query } from '../db.js';
import { expirarTurnos, turnoActivo, ultimaLectura } from '../turnos.js';
import {
  listarProductos, crearProducto, editarProducto, activarProducto, borrarProducto,
  productoActivo,
} from '../productos.js';
import { listarAnomalias, resumenAnomalias, estadoModelo } from '../anomalias.js';
import { pedirTara, nodoConectado } from '../ws.js';

const router = Router();
router.use(autenticar, soloAdmin);

// GET /api/admin/estado -> turno actual (con usuario), última lectura,
// producto configurado y cuántas anomalías hay abiertas
router.get('/estado', async (req, res) => {
  await expirarTurnos();
  const [turno, lectura, producto, anomalias] = await Promise.all([
    turnoActivo(), ultimaLectura(), productoActivo(), resumenAnomalias().catch(() => null),
  ]);
  res.json({ turno, lectura, producto, anomalias });
});

// GET /api/admin/lecturas?minutos=60 -> serie para las gráficas (máx. ~300 puntos)
router.get('/lecturas', async (req, res) => {
  const minutos = Math.min(Math.max(Number(req.query.minutos) || 60, 1), 7 * 24 * 60);
  const segundosPorPunto = Math.max(1, Math.ceil((minutos * 60) / 300));
  const { rows } = await query(
    `select date_bin(make_interval(secs => $2), creado_en, timestamptz '2000-01-01') as momento,
            round(avg(botellas))::int    as botellas,
            round(avg((to_jsonb(l) ->> 'gramos')::numeric), 1)::float as gramos,
            round(avg(temperatura), 1)::float as temperatura,
            round(avg(humedad), 1)::float     as humedad,
            bool_or(puerta_abierta)       as puerta_abierta
       from lecturas l
      where creado_en > now() - make_interval(mins => $1)
      group by 1 order by 1`,
    [minutos, segundosPorPunto],
  );
  res.json(rows);
});

// GET /api/admin/cuentas?pagada=false -> cuentas con bebidas, con su usuario
router.get('/cuentas', async (req, res) => {
  const pagada = req.query.pagada === 'true';
  const { rows } = await query(
    `select c.id, c.fecha::text, c.bebidas, c.pagada, c.pagada_en,
            u.id as usuario_id, u.nombre, u.email, u.foto_url
       from cuentas c join usuarios u on u.id = c.usuario_id
      where c.pagada = $1 and c.bebidas > 0
      order by c.fecha desc, u.nombre
      limit 500`,
    [pagada],
  );
  res.json(rows);
});

// PATCH /api/admin/cuentas/:id { pagada } -> marcar pagada / no pagada
router.patch('/cuentas/:id', async (req, res) => {
  const { pagada } = req.body ?? {};
  if (typeof pagada !== 'boolean') return res.status(400).json({ error: 'pagada debe ser true o false' });
  const { rows } = await query(
    `update cuentas set pagada = $2, pagada_en = case when $2 then now() end
      where id = $1 returning id, fecha::text, bebidas, pagada, pagada_en`,
    [Number(req.params.id), pagada],
  );
  if (!rows[0]) return res.status(404).json({ error: 'Cuenta no encontrada' });
  res.json(rows[0]);
});

// GET /api/admin/turnos?limite=50 -> historial de usos del refrigerador
router.get('/turnos', async (req, res) => {
  const limite = Math.min(Number(req.query.limite) || 50, 500);
  const { rows } = await query(
    `select t.id, t.estado, t.abierto_en, t.cerrado_en, t.botellas_inicio, t.botellas_fin,
            t.retiradas, t.corte_automatico, u.nombre, u.email, u.rol
       from turnos t left join usuarios u on u.id = t.usuario_id
      where t.estado in ('abierto', 'cerrado', 'liberado')
      order by t.id desc limit $1`,
    [limite],
  );
  res.json(rows);
});

// POST /api/admin/liberar -> cancela el turno activo si el refrigerador quedó trabado
router.post('/liberar', async (req, res) => {
  const { rows } = await query(
    `update turnos set estado = 'liberado', cerrado_en = now()
      where estado in ('pendiente', 'abierto') returning id`,
  );
  res.json({ ok: rows.length > 0 });
});

// ---------------------------------------------------------------------------
// El cero de la balanza
//
// La celda deriva: con el estante vacío puede marcar 80 g hoy y 100 g dentro
// de un rato, y ese sobrante se arrastra a todos los conteos. Es justo lo que
// el autodiagnóstico levanta como `peso_fuera_de_multiplo`, así que el aviso y
// la cura tienen que estar a un clic de distancia.
//
// Rehacer el cero era abrir Thonny y editar firmware/config.py. Ahora es este
// botón. La ESCALA no se toca desde acá: es la pendiente de la celda, no se
// corre sola, y tocarla a ciegas rompe la proporción de todas las medidas.
// ---------------------------------------------------------------------------

// Un estante lleno son más de 8000 g. Por encima de esto no se está corrigiendo
// una deriva: se está por borrar el stock, y eso no se hace por accidente.
const MAXIMO_PARA_TARAR_G = 2000;

// POST /api/admin/balanza/tara
router.post('/balanza/tara', async (req, res) => {
  if (!nodoConectado()) {
    return res.status(409).json({ error: 'El nodo no está conectado: no hay a quién darle la orden' });
  }

  await expirarTurnos();
  if (await turnoActivo()) {
    return res.status(409).json({
      error: 'Hay un turno activo. Espera a que se cierre la puerta y vuelve a intentarlo.',
    });
  }

  const lectura = await ultimaLectura();
  if (!lectura?.en_linea) {
    return res.status(409).json({ error: 'El nodo no está enviando lecturas en este momento' });
  }
  if (Number.isFinite(lectura.gramos) && Math.abs(lectura.gramos) > MAXIMO_PARA_TARAR_G) {
    return res.status(409).json({
      error: `La balanza mide ${lectura.gramos.toFixed(1)} g. Tarar es declarar que eso vale cero, `
        + 'así que el estante tiene que estar vacío.',
    });
  }

  try {
    const r = await pedirTara();
    res.json({
      ok: true,
      antes: Number.isFinite(r.antes) ? r.antes : null,
      ahora: Number.isFinite(r.ahora) ? r.ahora : null,
      // Si no se pudo escribir el archivo, el cero nuevo vale hasta el próximo
      // reinicio de la placa. Se avisa en vez de callarlo.
      guardado: r.guardado !== false,
    });
  } catch (e) {
    res.status(504).json({ error: e.message });
  }
});

// ---------------------------------------------------------------------------
// Productos
//
// El peso unitario dejó de estar quemado en firmware/config.py: se configura
// acá y el cambio surte efecto en la siguiente lectura, sin reprogramar la
// placa con Thonny.
// ---------------------------------------------------------------------------

function validarProducto({ nombre, peso_unitario, tolerancia_g }, { parcial = false } = {}) {
  if (!parcial || nombre !== undefined) {
    if (typeof nombre !== 'string' || nombre.trim().length < 2 || nombre.length > 80) {
      return 'nombre debe tener entre 2 y 80 caracteres';
    }
  }
  if (!parcial || peso_unitario !== undefined) {
    const p = Number(peso_unitario);
    if (!Number.isFinite(p) || p <= 0 || p > 20000) return 'peso_unitario debe estar entre 0 y 20000 gramos';
  }
  if (tolerancia_g !== undefined && tolerancia_g !== null) {
    const t = Number(tolerancia_g);
    if (!Number.isFinite(t) || t <= 0 || t > 5000) return 'tolerancia_g debe estar entre 0 y 5000 gramos';
  }
  return null;
}

// GET /api/admin/productos
router.get('/productos', async (req, res) => {
  res.json(await listarProductos());
});

// POST /api/admin/productos { nombre, peso_unitario, tolerancia_g? }
router.post('/productos', async (req, res) => {
  const cuerpo = req.body ?? {};
  const error = validarProducto(cuerpo);
  if (error) return res.status(400).json({ error });
  try {
    res.status(201).json(await crearProducto({
      nombre: cuerpo.nombre.trim(),
      peso_unitario: Number(cuerpo.peso_unitario),
      tolerancia_g: cuerpo.tolerancia_g === undefined ? 30 : Number(cuerpo.tolerancia_g),
    }));
  } catch (e) {
    if (e.code === '23505') return res.status(409).json({ error: 'Ya existe un producto con ese nombre' });
    throw e;
  }
});

// PATCH /api/admin/productos/:id
router.patch('/productos/:id', async (req, res) => {
  const cuerpo = req.body ?? {};
  const error = validarProducto(cuerpo, { parcial: true });
  if (error) return res.status(400).json({ error });
  const fila = await editarProducto(Number(req.params.id), {
    nombre: cuerpo.nombre?.trim(),
    peso_unitario: cuerpo.peso_unitario === undefined ? undefined : Number(cuerpo.peso_unitario),
    tolerancia_g: cuerpo.tolerancia_g === undefined ? undefined : Number(cuerpo.tolerancia_g),
  });
  if (!fila) return res.status(404).json({ error: 'Producto no encontrado' });
  res.json(fila);
});

// POST /api/admin/productos/:id/activar -> es el que está en la balanza
router.post('/productos/:id/activar', async (req, res) => {
  const fila = await activarProducto(Number(req.params.id));
  if (!fila) return res.status(404).json({ error: 'Producto no encontrado' });
  res.json(fila);
});

// DELETE /api/admin/productos/:id (no se borra el activo)
router.delete('/productos/:id', async (req, res) => {
  const ok = await borrarProducto(Number(req.params.id));
  if (!ok) return res.status(409).json({ error: 'No se puede borrar el producto activo' });
  res.json({ ok: true });
});

// POST /api/admin/productos/:id/pesar { unidades }
//
// Ayudante de configuración: se ponen N unidades en el estante, se dice cuántas
// son, y el peso unitario sale de la propia balanza. Evita tener que buscar el
// peso en una etiqueta y evita el error de tipeo, que acá cuesta cobros malos.
router.post('/productos/:id/pesar', async (req, res) => {
  const unidades = Number((req.body ?? {}).unidades);
  if (!Number.isInteger(unidades) || unidades < 1 || unidades > 100) {
    return res.status(400).json({ error: 'unidades debe ser un entero entre 1 y 100' });
  }
  const lectura = await ultimaLectura();
  if (!lectura?.en_linea) {
    return res.status(409).json({ error: 'El nodo no está enviando lecturas en este momento' });
  }
  if (!Number.isFinite(lectura.gramos)) {
    return res.status(409).json({ error: 'El nodo todavía no manda gramos: falta actualizar el firmware' });
  }
  const peso = lectura.gramos / unidades;
  if (peso <= 0) {
    return res.status(409).json({ error: `La balanza mide ${lectura.gramos} g: no se puede repartir entre ${unidades}` });
  }
  const fila = await editarProducto(Number(req.params.id), { peso_unitario: Math.round(peso * 100) / 100 });
  if (!fila) return res.status(404).json({ error: 'Producto no encontrado' });
  res.json({ ...fila, medido_g: lectura.gramos, unidades });
});

// ---------------------------------------------------------------------------
// Autodiagnóstico
// ---------------------------------------------------------------------------

// GET /api/admin/anomalias?abiertas=true
router.get('/anomalias', async (req, res) => {
  res.json(await listarAnomalias({ abiertas: req.query.abiertas === 'true' }));
});

// POST /api/admin/anomalias/:id/resolver -> el personal la revisó y la cierra
router.post('/anomalias/:id/resolver', async (req, res) => {
  const { rows } = await query(
    `update anomalias set resuelta_en = now() where id = $1 and resuelta_en is null returning id`,
    [Number(req.params.id)],
  );
  res.json({ ok: rows.length > 0 });
});

// GET /api/admin/anomalias/modelo -> los umbrales aprendidos y cuándo.
// Va además cuántas lecturas del histórico son simuladas: un umbral que
// parece medido y no lo es engaña, así que la web lo tiene que poder decir.
router.get('/anomalias/modelo', async (req, res) => {
  const umbrales = await estadoModelo();
  let simuladas = 0;
  try {
    const { rows } = await query('select count(*)::int as n from lecturas where simulado');
    simuladas = rows[0].n;
  } catch {
    simuladas = 0;   // migración 03 pendiente: no hay ninguna simulada
  }
  res.json({ umbrales, simuladas });
});

export default router;
