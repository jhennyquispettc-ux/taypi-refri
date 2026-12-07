// =====================================================================
// Aprendizaje de los umbrales del detector de anomalías
//
// Aprende cómo se ve el comportamiento NORMAL del refrigerador a partir del
// histórico real de la tabla lecturas, y de ahí deduce los umbrales con los
// que src/anomalias.js decide qué es anómalo.
//
// POR QUÉ NO SUPERVISADO
// No existe un conjunto de lecturas etiquetadas como "anómalas", y fabricarlo
// sería inventar el resultado. Lo que sí hay es mucho dato de funcionamiento
// normal. Entonces se modela la distribución de lo normal y se marca lo que
// se sale: eso es detección de anomalías no supervisada.
//
// POR QUÉ ESTOS ESTIMADORES
// - La sigma del ruido se estima sobre las DIFERENCIAS entre lecturas
//   consecutivas, no sobre los valores. Si se usaran los valores, una deriva
//   lenta o un retiro inflarían la sigma y el detector se volvería ciego:
//   aprendería que la falla es normal. Restar dos lecturas seguidas elimina
//   cualquier tendencia lenta y deja solo el ruido.
// - Se usa la MAD (desviación absoluta mediana) en vez de la desviación
//   típica: un solo golpe en la mesa arruina una desviación típica, pero no
//   mueve una mediana.
// - Los umbrales se fijan en un percentil alto de lo observado sano, no en un
//   número elegido a mano. Así cada umbral se puede rastrear hasta el dato
//   que lo produjo.
//
// Este módulo es puro: recibe filas y devuelve números. Lo usan tanto
// scripts/entrenar-anomalias.mjs como scripts/servidor-demo.mjs, y está
// cubierto por test/flujo.test.js.
// =====================================================================

export const VENTANA_ESTABLE = 20;      // lecturas seguidas para dar el peso por asentado
export const VENTANA_TEMP_S = 600;      // 10 min para medir la pendiente de temperatura
const SPAN_MINIMO_MS = 60_000;          // sin intervalo real, la pendiente no significa nada
const HUECO_MS = 5000;                  // más de esto entre dos lecturas: hubo un corte

export const mediana = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const percentil = (xs, p) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

// MAD -> sigma. El 1.4826 es la constante que hace que la MAD de una
// distribución normal coincida con su desviación típica.
export const sigmaRobusta = (xs) => {
  const m = mediana(xs);
  if (m === null) return null;
  const mad = mediana(xs.map((x) => Math.abs(x - m)));
  return mad === null ? null : mad * 1.4826;
};

export function pendientePorMinuto(puntos) {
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

const ms = (v) => (v instanceof Date ? v.getTime() : new Date(v).getTime());

/**
 * @param filas lecturas ordenadas por creado_en ascendente, con
 *   { gramos, temperatura, humedad, puerta_abierta, creado_en }
 * @returns { parametros: { clave: { valor, n } }, resumen }
 */
export function aprender(filas) {
  const parametros = {};
  const resumen = { total: filas.length };

  const conGramos = filas.filter((r) => Number.isFinite(r.gramos));
  const cerradas = conGramos.filter((r) => !r.puerta_abierta);
  resumen.conGramos = conGramos.length;
  resumen.cerradas = cerradas.length;

  // --- Ruido de la balanza en reposo -----------------------------------
  // Solo entre lecturas consecutivas con la puerta cerrada: al abrirla, las
  // diferencias dejan de ser ruido y pasan a ser gente sacando botellas.
  if (cerradas.length >= 60) {
    const diffs = [];
    for (let i = 1; i < conGramos.length; i++) {
      const a = conGramos[i - 1], b = conGramos[i];
      if (a.puerta_abierta || b.puerta_abierta) continue;
      if (ms(b.creado_en) - ms(a.creado_en) > HUECO_MS) continue;   // hubo un hueco
      diffs.push(b.gramos - a.gramos);
    }
    // La diferencia de dos lecturas independientes tiene sigma por raíz de 2
    const sigma = diffs.length >= 30 ? sigmaRobusta(diffs) / Math.SQRT2 : null;
    if (sigma && sigma > 0) {
      parametros.ruido_sigma_g = { valor: Math.round(sigma * 100) / 100, n: diffs.length };

      // k se elige para que NINGUNA ventana sana del histórico dé falsa
      // alarma: se mira el rango de las ventanas observadas, se toma el
      // percentil 99,9 y se le deja un 20 % de margen.
      //
      // La ventana tiene que ser **continua**. Entre dos lecturas con la
      // puerta cerrada puede haber habido una apertura entera, y entonces el
      // rango no es ruido sino la botella que alguien sacó: una sola ventana
      // así mete 360 g en la distribución y k se va a 350. El umbral queda
      // tan ancho que el detector de peso inestable no salta nunca. Es
      // además lo que hace el detector en vivo, que descarta sus ventanas al
      // abrirse la puerta (ver anomalias.js): acá hay que imitarlo.
      const rangos = [];
      let tramo = 0;   // índice de la primera lectura del tramo continuo actual
      for (let i = 1; i < cerradas.length; i++) {
        if (ms(cerradas[i].creado_en) - ms(cerradas[i - 1].creado_en) > HUECO_MS) tramo = i;
        const desde = i - VENTANA_ESTABLE + 1;
        if (desde < tramo || desde < 0) continue;
        const v = cerradas.slice(desde, i + 1);
        rangos.push(Math.max(...v.map((x) => x.gramos)) - Math.min(...v.map((x) => x.gramos)));
      }
      const p999 = percentil(rangos, 99.9);
      if (p999 !== null) {
        parametros.k_sigma = {
          valor: Math.round(Math.max(3, (p999 * 1.2) / sigma) * 100) / 100,
          n: rangos.length,
        };
        resumen.rangoMediana = mediana(rangos);
        resumen.rangoP999 = p999;
      }
    }
  }

  // --- Cuántas repeticiones idénticas son normales ---------------------
  let racha = 0, maxRachaPeso = 0, anterior = null;
  for (const r of conGramos) {
    if (r.gramos === anterior) racha += 1;
    else { racha = 1; anterior = r.gramos; }
    if (racha > maxRachaPeso) maxRachaPeso = racha;
  }
  resumen.maxRachaPeso = maxRachaPeso;
  if (conGramos.length >= 300) {
    // Un sensor sano repitió como mucho maxRachaPeso veces seguidas. El
    // umbral se pone bien por encima: el triple, y nunca menos de 60.
    parametros.n_pegado = { valor: Math.max(60, maxRachaPeso * 3), n: conGramos.length };
  }

  let rc = 0, maxRachaClima = 0, antT = null, antH = null;
  for (const r of filas) {
    if (r.temperatura === antT && r.humedad === antH) rc += 1;
    else { rc = 1; antT = r.temperatura; antH = r.humedad; }
    if (rc > maxRachaClima) maxRachaClima = rc;
  }
  resumen.maxRachaClima = maxRachaClima;
  if (filas.length >= 900) {
    parametros.n_clima_pegado = { valor: Math.max(300, maxRachaClima * 3), n: filas.length };
  }

  // --- Pendiente normal de la temperatura ------------------------------
  const temps = filas
    .filter((r) => !r.puerta_abierta && Number.isFinite(r.temperatura))
    .map((r) => ({ v: r.temperatura, t: ms(r.creado_en) }));
  const pendientes = [];
  for (let i = 0; i < temps.length; i += 60) {
    const hasta = temps[i].t + VENTANA_TEMP_S * 1000;
    const v = [];
    for (let j = i; j < temps.length && temps[j].t <= hasta; j++) v.push(temps[j]);
    const s = pendientePorMinuto(v);
    if (s !== null) pendientes.push(Math.abs(s));
  }
  resumen.pendientes = pendientes.length;
  if (pendientes.length >= 10) {
    const p99 = percentil(pendientes, 99);
    parametros.pendiente_temp_max = {
      valor: Math.max(0.02, Math.round(p99 * 1.5 * 1000) / 1000),
      n: pendientes.length,
    };
    resumen.pendienteMediana = mediana(pendientes);
    resumen.pendienteP99 = p99;
  }

  parametros.ventana_estable = { valor: VENTANA_ESTABLE, n: null };

  return { parametros, resumen };
}

export const CLAVES_APRENDIBLES = [
  'ruido_sigma_g', 'k_sigma', 'n_pegado', 'n_clima_pegado', 'pendiente_temp_max',
];

// Guarda los parámetros. Recibe el ejecutor de consultas para poder usarse
// tanto con el pool de PostgreSQL como con PGlite en la demostración.
export async function guardar(ejecutar, parametros) {
  for (const [clave, { valor, n }] of Object.entries(parametros)) {
    await ejecutar(
      `insert into anomalias_modelo (clave, valor, n_muestras, entrenado_en)
       values ($1, $2, $3, now())
       on conflict (clave) do update
         set valor = excluded.valor, n_muestras = excluded.n_muestras,
             entrenado_en = excluded.entrenado_en`,
      [clave, valor, n],
    );
  }
  return Object.keys(parametros).length;
}
