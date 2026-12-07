// Generador de un histórico de lecturas realista.
//
// Para qué: el detector de anomalías aprende sus umbrales del histórico del
// propio refrigerador, y un refrigerador recién instalado no tiene histórico.
// Esto permite mostrar el autodiagnóstico funcionando antes de tener días de
// datos reales. Lo que se simula es la **telemetría**, no los resultados: los
// umbrales se calculan igual, con el mismo código, sobre estas lecturas.
//
// Regla de diseño: lo que sale de acá tiene que ser *sano*. Si el generador
// metiera rarezas sin querer, el entrenamiento aprendería umbrales anchos y
// el detector quedaría ciego. La prueba `simulacion.test.js` verifica que
// sobre este histórico no se abre ninguna anomalía.
//
// Es determinista: con la misma semilla salen las mismas lecturas, así la
// prueba no depende de la suerte.

// mulberry32: generador con semilla, corto y suficiente para esto
function generador(semilla) {
  let a = semilla;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const POR_DEFECTO = {
  horas: 6,
  pesoUnitario: 362.04,   // Coca-Cola 300 ml de vidrio, llena
  unidadesIniciales: 12,
  ruidoG: 2,              // ruido del HX711 con esta celda, en gramos
  temperaturaBase: 5,     // consigna del refrigerador
  aperturasPorHora: 4,
  semilla: 20261207,
};

/**
 * Devuelve un arreglo de lecturas, una por segundo, ordenadas por tiempo.
 * Cada una tiene la forma que guarda la tabla `lecturas`.
 *
 * @param {object} opciones  ver POR_DEFECTO
 * @param {number} opciones.hasta  momento final en ms (por defecto, ahora)
 */
export function generarHistorial(opciones = {}) {
  const o = { ...POR_DEFECTO, ...opciones };
  const r = generador(o.semilla);
  const total = Math.round(o.horas * 3600);
  const hasta = o.hasta ?? Date.now();
  const desde = hasta - total * 1000;

  // Momentos en que alguien abre la puerta. Cada apertura dura entre 8 y 25 s
  // y se lleva una unidad (a veces ninguna: alguien que solo mira).
  const aperturas = [];
  const cuantas = Math.round(o.horas * o.aperturasPorHora);
  for (let i = 0; i < cuantas; i++) {
    const inicio = Math.floor(r() * (total - 60));
    aperturas.push({ inicio, fin: inicio + 8 + Math.floor(r() * 17), saca: r() < 0.8 });
  }
  aperturas.sort((a, b) => a.inicio - b.inicio);

  let unidades = o.unidadesIniciales;
  let siguiente = 0;
  let abiertaHasta = -1;
  let sacaAlCerrar = false;

  const lecturas = [];
  for (let s = 0; s < total; s++) {
    // ¿empieza una apertura en este segundo?
    while (siguiente < aperturas.length && aperturas[siguiente].inicio === s) {
      const a = aperturas[siguiente++];
      if (a.fin > abiertaHasta) { abiertaHasta = a.fin; sacaAlCerrar = a.saca; }
    }
    const abierta = s <= abiertaHasta;
    // La unidad se descuenta al cerrar, que es cuando el peso se asienta
    if (!abierta && sacaAlCerrar) {
      if (unidades > 0) unidades -= 1;
      sacaAlCerrar = false;
      // Cuando se vacía, el encargado repone
      if (unidades === 0) unidades = o.unidadesIniciales;
    }

    // Peso: con la puerta abierta la mano y el aire mueven la celda bastante
    // más. Es ruido honesto, no una anomalía: el detector solo mira el peso
    // con la puerta cerrada.
    const ruido = (r() - 0.5) * 2 * o.ruidoG * (abierta ? 6 : 1);
    const gramos = +(unidades * o.pesoUnitario + ruido).toFixed(1);

    // Temperatura: ciclo del compresor de ~20 min, ±0.35 °C, más ruido del
    // DHT22 (resolución 0.1 °C). Con la puerta abierta sube un poco.
    const ciclo = Math.sin((2 * Math.PI * s) / 1200) * 0.35;
    const porPuerta = abierta ? 0.4 * ((s - (abiertaHasta - 20)) / 20) : 0;
    const temperatura = +(o.temperaturaBase + ciclo + Math.max(0, porPuerta) + (r() - 0.5) * 0.1).toFixed(1);
    const humedad = +(58 + Math.sin((2 * Math.PI * s) / 1800) * 3 + (r() - 0.5) * 1.2).toFixed(1);

    lecturas.push({
      gramos,
      botellas: unidades,
      temperatura,
      humedad,
      puerta_abierta: abierta,
      creado_en: new Date(desde + s * 1000),
    });
  }
  return lecturas;
}
