// Pruebas del aprendizaje de umbrales (src/aprendizaje.js).
//
// Se usan series sintéticas con ruido conocido y un generador con semilla
// fija: así la prueba es reproducible y se puede comprobar que el estimador
// recupera el valor que se le puso.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aprender, mediana, percentil, sigmaRobusta, pendientePorMinuto } from '../src/aprendizaje.js';

// Generador con semilla (mulberry32): mismas series en cada ejecución
function generador(semilla) {
  let a = semilla;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Box-Muller: ruido normal a partir de uniforme
function normal(r) {
  const u = Math.max(r(), 1e-9);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

const T0 = Date.UTC(2026, 0, 1);

function serie({ n = 1200, sigma = 5, deriva = 0, base = 4000, semilla = 7, pendienteTemp = 0 }) {
  const r = generador(semilla);
  return Array.from({ length: n }, (_, i) => ({
    gramos: +(base + deriva * i + normal(r) * sigma).toFixed(2),
    temperatura: +(5 + pendienteTemp * (i / 60) + normal(r) * 0.05).toFixed(2),
    humedad: +(55 + normal(r) * 0.5).toFixed(2),
    puerta_abierta: false,
    creado_en: new Date(T0 + i * 1000),
  }));
}

test('la mediana, el percentil y la MAD hacen lo que dicen', () => {
  assert.equal(mediana([3, 1, 2]), 2);
  assert.equal(mediana([4, 1, 2, 3]), 2.5);
  assert.equal(mediana([]), null);
  assert.equal(percentil([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 6);
  // Para una normal, MAD · 1.4826 recupera la desviación típica
  const r = generador(3);
  const xs = Array.from({ length: 4000 }, () => normal(r) * 10);
  assert.ok(Math.abs(sigmaRobusta(xs) - 10) < 1.5, `dio ${sigmaRobusta(xs)}`);
});

test('una mediana no se deja arrastrar por un valor absurdo', () => {
  // Esta es la razón de usar MAD y no desviación típica: un solo golpe en la
  // mesa arruinaría una desviación típica.
  const limpios = [10, 11, 9, 10, 11, 9, 10];
  const conGolpe = [...limpios, 9000];
  const antes = sigmaRobusta(limpios);
  const despues = sigmaRobusta(conGolpe);
  assert.ok(Math.abs(despues - antes) < antes * 0.6, `pasó de ${antes} a ${despues}`);
});

test('recupera el ruido real de la balanza', () => {
  const { parametros } = aprender(serie({ sigma: 5 }));
  const sigma = parametros.ruido_sigma_g.valor;
  assert.ok(sigma > 3.5 && sigma < 6.5, `estimó ${sigma} g para un ruido real de 5 g`);
  assert.ok(parametros.ruido_sigma_g.n > 1000);
});

test('una deriva lenta NO infla el ruido aprendido', () => {
  // Es la propiedad que justifica estimar sobre las diferencias entre
  // lecturas consecutivas y no sobre los valores. Acá el peso se corre 600 g
  // a lo largo de la serie: si el estimador mirara los valores, aprendería
  // una sigma enorme y el detector quedaría ciego justo ante la deriva que
  // tiene que encontrar.
  const conDeriva = aprender(serie({ sigma: 5, deriva: 0.5 })).parametros.ruido_sigma_g.valor;
  const sinDeriva = aprender(serie({ sigma: 5, deriva: 0 })).parametros.ruido_sigma_g.valor;
  assert.ok(conDeriva > 3.5 && conDeriva < 6.5, `con deriva estimó ${conDeriva} g`);
  assert.ok(Math.abs(conDeriva - sinDeriva) < 1.5, `${sinDeriva} vs ${conDeriva}`);
});

test('k nunca baja de 3 y crece si las ventanas son más anchas', () => {
  const tranquila = aprender(serie({ sigma: 5, semilla: 11 })).parametros.k_sigma.valor;
  assert.ok(tranquila >= 3, `dio ${tranquila}`);
  // El umbral resultante tiene que cubrir el peor rango sano observado
  const { parametros } = aprender(serie({ sigma: 5, semilla: 11 }));
  const umbral = parametros.k_sigma.valor * parametros.ruido_sigma_g.valor;
  assert.ok(umbral > 15 && umbral < 80, `umbral de ${umbral.toFixed(1)} g`);
});

test('aprende cuántas repeticiones idénticas son normales', () => {
  const filas = serie({ n: 1000 });
  // Un tramo de 40 lecturas idénticas, como el de una balanza muy quieta
  for (let i = 100; i < 140; i++) filas[i].gramos = 4000;
  const { parametros, resumen } = aprender(filas);
  assert.equal(resumen.maxRachaPeso, 40);
  assert.equal(parametros.n_pegado.valor, 120, 'el umbral es el triple de lo observado');
});

test('con poco histórico no inventa umbrales: deja los de por defecto', () => {
  const { parametros } = aprender(serie({ n: 40 }));
  assert.ok(!('ruido_sigma_g' in parametros), 'no debería estimar sigma con 40 lecturas');
  assert.ok(!('n_pegado' in parametros));
  assert.ok(!('n_clima_pegado' in parametros));
  // ventana_estable es de diseño, no se aprende
  assert.equal(parametros.ventana_estable.n, null);
});

test('la pendiente exige un intervalo de tiempo real', () => {
  const juntas = Array.from({ length: 50 }, (_, i) => ({ v: i, t: T0 + i }));   // 50 ms en total
  assert.equal(pendientePorMinuto(juntas), null, 'sin intervalo no se puede estimar nada');

  // Una rampa de 1 unidad por minuto, medida sobre 20 min
  const rampa = Array.from({ length: 1200 }, (_, i) => ({ v: i / 60, t: T0 + i * 1000 }));
  assert.ok(Math.abs(pendientePorMinuto(rampa) - 1) < 0.01);
});

test('mide la pendiente normal de la temperatura del refrigerador', () => {
  const { parametros } = aprender(serie({ n: 2400, pendienteTemp: 0 }));
  assert.ok(parametros.pendiente_temp_max.valor >= 0.02);
  assert.ok(parametros.pendiente_temp_max.valor < 1, `dio ${parametros.pendiente_temp_max.valor}`);
});

test('una apertura en medio del histórico NO ensancha el umbral', () => {
  // El defecto que esto previene: las ventanas se tomaban sobre las lecturas
  // con la puerta cerrada *una detrás de otra*, sin mirar si entre dos de
  // ellas había pasado una apertura entera. Una sola ventana a caballo de una
  // apertura aporta un rango de una botella (362 g) y k se va a 350: el
  // umbral queda tan ancho que el detector de peso inestable no salta nunca.
  const PESO = 362.04;
  const r = generador(5);
  const filas = [];
  let unidades = 12;
  for (let i = 0; i < 2400; i++) {
    // Cada 300 s alguien abre 15 s y se lleva una unidad
    const fase = i % 300;
    const abierta = fase < 15;
    if (fase === 15) unidades = unidades > 1 ? unidades - 1 : 12;
    filas.push({
      gramos: +(unidades * PESO + normal(r) * 2).toFixed(2),
      temperatura: 5, humedad: 55,
      puerta_abierta: abierta,
      creado_en: new Date(T0 + i * 1000),
    });
  }

  const { parametros } = aprender(filas);
  const umbral = parametros.k_sigma.valor * parametros.ruido_sigma_g.valor;
  assert.ok(umbral < PESO / 4, `umbral de ${umbral.toFixed(1)} g: una botella pasaría desapercibida`);
  assert.ok(umbral > 8, `umbral de ${umbral.toFixed(1)} g: demasiado justo, daría falsas alarmas`);
});
