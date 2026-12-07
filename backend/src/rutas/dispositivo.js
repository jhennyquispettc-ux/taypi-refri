// Endpoints del ESP32 (header x-device-key).
// Son el respaldo del canal WebSocket: los usa firmware/main_http.py.
import { Router } from 'express';
import { autenticarDispositivo } from '../auth.js';
import { registrarLectura, registrarApertura, registrarCorte, registrarCierre } from '../turnos.js';
import { resolverConteo } from '../productos.js';

const router = Router();
router.use(autenticarDispositivo);

function botellasValidas(valor) {
  return Number.isInteger(valor) && valor >= 0 && valor <= 100;
}

function numeroOpcional(valor) {
  return valor === null || valor === undefined ? null : Number(valor);
}

// Los gramos pueden venir negativos y se aceptan: un cero corrido es justo lo
// que el autodiagnóstico tiene que poder ver.
function gramosOpcional(valor) {
  const n = Number(valor);
  return Number.isFinite(n) && n > -5000 && n < 50000 ? n : null;
}

// POST /api/dispositivo/lectura  (cada 1 s)
// { gramos, botellas, temperatura, humedad, puerta_abierta } -> { turno, estado, sin_usuario }
router.post('/lectura', async (req, res) => {
  const { gramos, botellas, temperatura, humedad, puerta_abierta } = req.body ?? {};
  if (botellas !== null && botellas !== undefined && !botellasValidas(botellas)) {
    return res.status(400).json({ error: 'botellas debe ser un entero entre 0 y 100' });
  }
  res.json(await registrarLectura({
    gramos: gramosOpcional(gramos),
    botellas: botellas ?? null,
    temperatura: numeroOpcional(temperatura),
    humedad: numeroOpcional(humedad),
    puerta_abierta: Boolean(puerta_abierta),
  }));
});

// POST /api/dispositivo/apertura | corte | cierre   { gramos, botellas }
//
// El conteo se calcula con el peso del producto configurado en la base. Lo que
// manda el nodo se usa solo como respaldo si no vienen gramos, que es el
// comportamiento anterior a la migración 02.
const eventos = { apertura: registrarApertura, corte: registrarCorte, cierre: registrarCierre };
for (const [nombre, registrar] of Object.entries(eventos)) {
  router.post(`/${nombre}`, async (req, res) => {
    const cuerpo = req.body ?? {};
    const gramos = gramosOpcional(cuerpo.gramos);
    if (gramos === null && !botellasValidas(cuerpo.botellas)) {
      return res.status(400).json({ error: 'hace falta gramos, o botellas como entero entre 0 y 100' });
    }
    const { botellas } = await resolverConteo(
      gramos,
      botellasValidas(cuerpo.botellas) ? cuerpo.botellas : null,
    );
    if (!botellasValidas(botellas)) {
      return res.status(400).json({ error: 'el conteo resultante está fuera de rango' });
    }
    res.json(await registrar(botellas));
  });
}

export default router;
