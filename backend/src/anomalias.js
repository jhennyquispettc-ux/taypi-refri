// =====================================================================
// Capa de autodiagnóstico: detección de anomalías sobre el flujo de lecturas
//
// POR QUÉ EXISTE
// El peor modo de falla de este sistema no es el robo: es que la balanza se
// desvíe de a poco y nadie se entere. El sistema seguiría contando y cobrando
// con total confianza, y todos los cobros serían equivocados. Un error que
// avisa es un problema; un error silencioso en un sistema de cobro es otra
// cosa. Esta capa vigila la medición en vez de confiar en ella.
//
// QUÉ TIPO DE APRENDIZAJE ES
// No supervisado. Nadie etiquetó lecturas como "anómalas": no existe ese
// dataset y fabricarlo sería inventarlo. En su lugar se aprende cómo se ve el
// comportamiento NORMAL a partir del histórico real de la tabla lecturas, y se
// marca como anómalo lo que se sale de esa distribución.
//
// Los parámetros los calcula backend/scripts/entrenar-anomalias.mjs y quedan
// en la tabla anomalias_modelo. Mientras no se haya entrenado se usan los
// valores de POR_DEFECTO, que son conservadores a propósito.
//
// Es detección estadística de anomalías (control estadístico de proceso), no
// una red neuronal. Se dice así y punto: la ventaja es que cada umbral se
// puede explicar y rastrear hasta el dato que lo produjo.
// =====================================================================
import { query } from './db.js';
import { sobrante } from './productos.js';

// ---------------------------------------------------------------------------
// Parámetros
// ---------------------------------------------------------------------------
const POR_DEFECTO = {
  ruido_sigma_g: 8,          // desviación típica del peso con la puerta cerrada
  k_sigma: 4,                // umbral = k · σ  (4σ ≈ 1 falsa alarma cada 15 000)
  n_pegado: 300,             // lecturas idénticas seguidas = sensor muerto (5 min)
  n_clima_pegado: 900,       // el DHT22 cambia poco: hacen falta 15 min para dudar
  pendiente_temp_max: 0.08,  // °C por minuto sostenidos con la puerta cerrada
  ventana_estable: 20,       // lecturas seguidas para considerar el peso asentado
  ventana_temp: 600,         // 10 min de histórico para medir la pendiente
};

const VIGENCIA_MODELO_MS = 60_000;
let modelo = null;
let modeloLeidoEn = 0;

async function parametros() {
  if (modelo && Date.now() - modeloLeidoEn < VIGENCIA_MODELO_MS) return modelo;
  let aprendidos = {};
  try {
    const { rows } = await query(`select clave, valor::float from anomalias_modelo`);
    aprendidos = Object.fromEntries(rows.map((r) => [r.clave, r.valor]));
  } catch {
    aprendidos = {};   // sin entrenar todavía, o migración pendiente
  }
  modelo = { ...POR_DEFECTO, ...aprendidos };
  modeloLeidoEn = Date.now();
  return modelo;
}

export function olvidarModelo() {
  modelo = null;
  modeloLeidoEn = 0;
}

// ---------------------------------------------------------------------------
// Estado en memoria
//
// Se pierde si el backend se reinicia, y está bien: son ventanas de minutos.
// Lo que no se pierde son las anomalías ya detectadas, que van a la base.
// ---------------------------------------------------------------------------
const TOPE = 1000;

const estado = {
  peso: [],                            // gramos con la puerta cerrada
  temp: [],                            // { v, t } con la puerta cerrada
  repetido: { valor: null, n: 0 },     // gramos idénticos seguidos
  clima: { t: null, h: null, n: 0 },   // temperatura y humedad idénticas seguidas
  puertaAbierta: false,
};

export function reiniciarEstado() {
  estado.peso = [];
  estado.temp = [];
  estado.repetido = { valor: null, n: 0 };
  estado.clima = { t: null, h: null, n: 0 };
  estado.puertaAbierta = false;
}

// ---------------------------------------------------------------------------
// Escritura
// ---------------------------------------------------------------------------

// El índice anomalias_una_abierta_por_tipo impide repetir la misma anomalía
// mientras la anterior siga abierta: no se inunda la pantalla con el mismo
// aviso cada segundo. La restricción la pone la base, no este código.
async function abrir(tipo, severidad, detalle, valor, esperado) {
  try {
    const { rows } = await query(
      `insert into anomalias (tipo, severidad, detalle, valor, esperado)
       values ($1, $2, $3, $4, $5)
       on conflict (tipo) where resuelta_en is null do nothing
       returning id, tipo, severidad, detalle, valor::float, esperado::float, creado_en`,
      [tipo, severidad, detalle, valor ?? null, esperado ?? null],
    );
    return rows[0] ?? null;      // null = ya estaba abierta
  } catch {
    return null;                 // migración pendiente: no se rompe la lectura
  }
}

async function cerrar(tipo) {
  try {
    await query(
      `update anomalias set resuelta_en = now() where tipo = $1 and resuelta_en is null`,
      [tipo],
    );
  } catch { /* migración pendiente */ }
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------
const mediana = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// Pendiente por mínimos cuadrados, en unidades por minuto.
//
// Exige que la ventana abarque al menos un minuto REAL. Sin esa guarda, un
// puñado de lecturas muy juntas (una reconexión, una ráfaga de reenvíos, o
// datos sembrados de golpe) divide por un intervalo casi cero y devuelve
// pendientes enormes que no significan nada. Eso abría alarmas de temperatura
// falsas, que es justo lo que este módulo tiene que evitar.
const SPAN_MINIMO_MS = 60_000;

function pendientePorMinuto(puntos) {
  const n = puntos.length;
  if (n < 10) return null;
  if (puntos[n - 1].t - puntos[0].t < SPAN_MINIMO_MS) return null;
  const t0 = puntos[0].t;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  for (const p of puntos) {
    const x = (p.t - t0) / 60000;
    sx += x; sy += p.v; sxy += x * p.v; sxx += x * x;
  }
  const d = n * sxx - sx * sx;
  return d === 0 ? null : (n * sxy - sx * sy) / d;
}

// ---------------------------------------------------------------------------
// El detector
//
// Se llama con cada lectura. Devuelve las anomalías que se abrieron en esta
// lectura (vacío la mayoría de las veces). No lanza nunca: si algo falla acá,
// el refrigerador tiene que seguir funcionando.
// ---------------------------------------------------------------------------
export async function revisar(lectura, producto) {
  try {
    return await detectar(lectura, producto);
  } catch (e) {
    console.error('Autodiagnóstico:', e.message);
    return [];
  }
}

async function detectar({ gramos, temperatura, humedad, puerta_abierta }, producto) {
  const p = await parametros();
  const nuevas = [];
  const ahora = Date.now();

  // Al abrir la puerta se descartan las ventanas: todo lo que viene después
  // es gente moviendo botellas, no el reposo que queremos medir.
  if (puerta_abierta && !estado.puertaAbierta) {
    estado.peso = [];
    estado.temp = [];
  }
  estado.puertaAbierta = puerta_abierta;

  // --- 1. Sensor de peso pegado -----------------------------------------
  // La celda de carga siempre tiene algo de ruido. Valores exactamente
  // idénticos durante minutos no son estabilidad: es un sensor que dejó de
  // responder y sigue devolviendo lo último que leyó.
  if (Number.isFinite(gramos)) {
    if (gramos === estado.repetido.valor) {
      estado.repetido.n += 1;
    } else {
      estado.repetido = { valor: gramos, n: 1 };
      await cerrar('sensor_pegado');
    }
    if (estado.repetido.n === Math.round(p.n_pegado)) {
      const a = await abrir(
        'sensor_pegado', 'grave',
        `La balanza devuelve ${gramos} g exactos desde hace ${Math.round(p.n_pegado)} lecturas. `
        + 'Una celda de carga sana nunca repite el mismo valor tanto tiempo: probablemente el HX711 dejó de responder.',
        gramos, null,
      );
      if (a) nuevas.push(a);
    }
  }

  // --- 2. Clima pegado --------------------------------------------------
  if (Number.isFinite(temperatura) && Number.isFinite(humedad)) {
    if (temperatura === estado.clima.t && humedad === estado.clima.h) {
      estado.clima.n += 1;
    } else {
      estado.clima = { t: temperatura, h: humedad, n: 1 };
      await cerrar('clima_pegado');
    }
    if (estado.clima.n === Math.round(p.n_clima_pegado)) {
      const a = await abrir(
        'clima_pegado', 'aviso',
        `El DHT22 informa ${temperatura} °C y ${humedad} % sin variar desde hace `
        + `${Math.round(p.n_clima_pegado)} lecturas. La humedad siempre fluctúa algo: el sensor puede estar colgado.`,
        temperatura, null,
      );
      if (a) nuevas.push(a);
    }
  }

  // --- Ventanas de reposo (solo con la puerta cerrada) -------------------
  if (!puerta_abierta) {
    if (Number.isFinite(gramos)) {
      estado.peso.push(gramos);
      if (estado.peso.length > TOPE) estado.peso.shift();
    }
    if (Number.isFinite(temperatura)) {
      estado.temp.push({ v: temperatura, t: ahora });
      if (estado.temp.length > TOPE) estado.temp.shift();
    }
  }

  const ventana = Math.round(p.ventana_estable);
  const ultimas = estado.peso.slice(-ventana);
  const umbralRuido = p.k_sigma * p.ruido_sigma_g;

  if (ultimas.length === ventana) {
    const rango = Math.max(...ultimas) - Math.min(...ultimas);

    // --- 3. Peso inestable con la puerta cerrada ------------------------
    // Nadie está sacando nada y el peso igual se mueve más de lo que
    // justifica el ruido aprendido: la bandeja roza algo, la celda está mal
    // montada o alguien golpea la mesa.
    if (rango > umbralRuido) {
      const a = await abrir(
        'peso_inestable', 'aviso',
        `Con la puerta cerrada el peso varía ${rango.toFixed(1)} g, y el ruido normal de esta balanza `
        + `es de ${p.ruido_sigma_g.toFixed(1)} g. Revisar el montaje de la celda: si la bandeja roza el cuerpo, `
        + 'parte del peso se descarga ahí y la lectura deja de ser proporcional.',
        rango, umbralRuido,
      );
      if (a) nuevas.push(a);
    } else {
      await cerrar('peso_inestable');

      // --- 4. El peso no es un múltiplo del producto --------------------
      // Esta es la prueba de realidad de la configuración, y la que detecta
      // la deriva. Si en el estante hay unidades enteras de un producto de
      // peso conocido, el total tiene que ser casi un múltiplo exacto de ese
      // peso. Cuando el sobrante crece, solo hay tres explicaciones:
      //   - el producto configurado no es el que está en la balanza,
      //   - una botella está acostada o apoyada en la pared,
      //   - el cero de la balanza se corrió.
      // Las tres hay que saberlas antes de seguir cobrando.
      if (producto) {
        const g = mediana(ultimas);
        const resto = sobrante(g, producto);
        const tolerancia = Math.max(producto.tolerancia_g, umbralRuido);
        if (resto !== null && Math.abs(resto) > tolerancia) {
          const a = await abrir(
            'peso_fuera_de_multiplo', 'grave',
            `La balanza mide ${g.toFixed(1)} g, que sobra ${resto.toFixed(1)} g respecto al múltiplo más `
            + `cercano de ${producto.peso_unitario} g (${producto.nombre}). O el producto configurado no es el `
            + 'que está en el estante, o una unidad está mal apoyada, o el cero se corrió. '
            + 'Mientras esto siga así, los conteos no son confiables.',
            resto, tolerancia,
          );
          if (a) nuevas.push(a);
        } else {
          await cerrar('peso_fuera_de_multiplo');
        }
      }
    }
  }

  // --- 5. Temperatura subiendo con la puerta cerrada ---------------------
  // Se exige además que la ventana cubra al menos la mitad de su duración
  // nominal: una pendiente medida sobre dos minutos de datos no dice nada
  // sobre si el refrigerador está perdiendo frío.
  const temps = estado.temp.filter((x) => ahora - x.t <= p.ventana_temp * 1000);
  const cubierta = temps.length >= 2 && temps[temps.length - 1].t - temps[0].t;
  const pendiente = cubierta >= p.ventana_temp * 500 ? pendientePorMinuto(temps) : null;
  if (pendiente !== null) {
    if (pendiente > p.pendiente_temp_max) {
      const a = await abrir(
        'temperatura_subiendo', 'grave',
        `La temperatura sube ${pendiente.toFixed(3)} °C por minuto con la puerta cerrada `
        + `(${(pendiente * 60).toFixed(1)} °C por hora). Con la puerta cerrada no debería subir: `
        + 'revisar el burlete y el compresor antes de que se corte la cadena de frío.',
        pendiente, p.pendiente_temp_max,
      );
      if (a) nuevas.push(a);
    } else {
      await cerrar('temperatura_subiendo');
    }
  }

  return nuevas;
}

// ---------------------------------------------------------------------------
// Eventos que no vienen del flujo de lecturas
// ---------------------------------------------------------------------------

// Apertura sin turno: no es una falla del sensor, es seguridad. Entra acá para
// que aparezca en la misma pantalla y pueda disparar el aviso local.
export async function anotarAperturaSinTurno(botellas) {
  return abrir(
    'apertura_sin_turno', 'grave',
    `La puerta se abrió sin que nadie tuviera turno asignado. Había ${botellas} unidades al abrir.`,
    botellas, null,
  );
}

export function cerrarAperturaSinTurno() {
  return cerrar('apertura_sin_turno');
}

// ---------------------------------------------------------------------------
// Consultas para la web
// ---------------------------------------------------------------------------
export async function listarAnomalias({ abiertas = false, limite = 100 } = {}) {
  const { rows } = await query(
    `select id, tipo, severidad, detalle, valor::float, esperado::float, creado_en, resuelta_en
       from anomalias
      ${abiertas ? 'where resuelta_en is null' : ''}
      order by resuelta_en is not null, creado_en desc
      limit $1`,
    [Math.min(limite, 500)],
  );
  return rows;
}

export async function resumenAnomalias() {
  const { rows } = await query(
    `select count(*) filter (where resuelta_en is null and severidad = 'grave')::int as graves,
            count(*) filter (where resuelta_en is null and severidad = 'aviso')::int as avisos
       from anomalias`,
  );
  return rows[0] ?? { graves: 0, avisos: 0 };
}

export async function estadoModelo() {
  try {
    const { rows } = await query(
      `select clave, valor::float, n_muestras, entrenado_en from anomalias_modelo order by clave`,
    );
    return rows;
  } catch {
    return [];
  }
}
