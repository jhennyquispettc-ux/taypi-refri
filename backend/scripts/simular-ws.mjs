// Simulador del ESP32 por WebSocket: mantiene una sola conexión abierta,
// manda lecturas cada 1 s y recibe el estado del turno en cuanto cambia.
// Sirve para probar el canal, la configuración de productos y el
// autodiagnóstico sin hardware.
//
// Uso: node --env-file=.env scripts/simular-ws.mjs [URL_WS]
//   URL por defecto: ws://localhost:3000/ws/dispositivo
//   SIM_PESO_G: peso real simulado de una unidad (por defecto 362.04)
//
// Comandos:
//   a        abrir la puerta
//   c <n>    cerrar quedando n unidades en el estante
//   k <n>    corte de los 2 min con n unidades
//   d <g>    correr el cero de la balanza g gramos (d 0 lo devuelve)
//   p        alternar "sensor pegado": devuelve siempre el mismo valor
//   t <n>    la temperatura empieza a subir n °C por minuto (t 0 la devuelve)
//   q        salir
import readline from 'node:readline';
import { WebSocket } from 'ws';
import { POR_DEFECTO } from '../src/simulacion.js';

const URL = process.argv[2] ?? 'ws://localhost:3000/ws/dispositivo';
const KEY = process.env.DEVICE_KEY;
if (!KEY) { console.error('Falta DEVICE_KEY en .env'); process.exit(1); }

// Peso real de lo que hay en el estante. No tiene que coincidir con el
// producto configurado en la web: justamente así se prueba qué pasa cuando
// no coincide.
const PESO = Number(process.env.SIM_PESO_G ?? 362.04);

let unidades = 12;
let deriva = 0;        // desvío del cero, en gramos
let pegado = false;    // el sensor dejó de responder
let abierta = false;
let socket = null;

let rampa = 0;         // °C por minuto que sube la temperatura
let rampaDesde = 0;

// El mismo ruido que usa el generador del histórico (src/simulacion.js). Si
// acá fuera mayor, el detector abriría "peso_inestable" apenas arranca: y
// tendría razón, porque la balanza se habría vuelto más ruidosa que cuando
// aprendió. Pero sería una falla del simulador, no del refrigerador.
const ruido = () => (Math.random() - 0.5) * 2 * POR_DEFECTO.ruidoG;
const gramos = () => (pegado ? 4321.0 : +(unidades * PESO + deriva + ruido()).toFixed(1));

// El refrigerador descongelándose: lo que debería abrir "temperatura_subiendo"
const temperatura = () => {
  const base = 4.5 + Math.random();
  const subida = rampa ? rampa * ((Date.now() - rampaDesde) / 60000) : 0;
  return +(base + subida).toFixed(1);
};

function enviar(mensaje) {
  if (socket?.readyState === 1) socket.send(JSON.stringify(mensaje));
  else console.error('Sin conexión');
}

// Los eventos llevan los gramos asentados; el conteo va solo como respaldo
const evento = (t) => enviar({
  t,
  gramos: +(unidades * PESO + deriva).toFixed(1),
  botellas: unidades,
});

function conectar() {
  socket = new WebSocket(URL, { headers: { 'x-device-key': KEY } });

  socket.on('open', () => console.log('Conectado a', URL));

  socket.on('message', (datos) => {
    const m = JSON.parse(datos);
    if (m.t === 'estado') {
      const led = m.sin_usuario ? 'rojo parpadea' : m.turno ? 'VERDE' : 'rojo';
      console.log(`estado: ${m.estado} | LED ${led}${m.estado === 'pendiente' ? ' | CERRADURA: pulso' : ''}`);
    } else if (m.t === 'tara') {
      // El botón de la web. Hace lo mismo que firmware/sensores.py: deja en
      // cero lo que la balanza mida ahora, que acá es justo la deriva.
      const antes = gramos();
      deriva = 0;
      console.log(`tara: marcaba ${antes} g, el cero vuelve a su sitio`);
      enviar({ t: 'tara_ok', antes, ahora: gramos(), offset: 0, guardado: true });
    } else {
      console.log(m);
    }
  });

  socket.on('close', (codigo, motivo) => {
    console.log('Desconectado', codigo, String(motivo));
    setTimeout(conectar, 2000);
  });
  socket.on('error', (e) => console.error('Error:', e.message));
}

conectar();

setInterval(() => {
  enviar({
    t: 'lectura',
    gramos: gramos(),
    botellas: unidades,
    temperatura: temperatura(),
    humedad: +(55 + Math.random() * 8).toFixed(1),
    puerta: abierta,
  });
}, 1000);

const rl = readline.createInterface({ input: process.stdin });
console.log(`Unidad simulada: ${PESO} g. Comandos: a | c <n> | k <n> | d <g> | p | t <n> | q`);
rl.on('line', (linea) => {
  const [cmd, n] = linea.trim().split(/\s+/);
  if (cmd === 'q') process.exit(0);
  if (cmd === 'a') { abierta = true; evento('apertura'); }
  if (cmd === 'k') { unidades = Number(n ?? unidades); evento('corte'); }
  if (cmd === 'c') {
    unidades = Number(n ?? unidades);
    abierta = false;
    evento('cierre');
  }
  if (cmd === 'd') {
    deriva = Number(n ?? 0);
    console.log(`Cero corrido ${deriva} g. Con la puerta cerrada, el autodiagnóstico debería `
      + 'abrir "peso_fuera_de_multiplo" en unos segundos.');
  }
  if (cmd === 't') {
    rampa = Number(n ?? 0);
    rampaDesde = Date.now();
    console.log(rampa
      ? `La temperatura sube ${rampa} °C/min. La alarma tarda unos 5 min a propósito: `
        + 'la ventana de la pendiente dura 10 min y se exige que esté cubierta a la mitad. '
        + 'Declarar "se está perdiendo el frío" con dos minutos de datos sería adivinar.'
      : 'Temperatura normal otra vez.');
  }
  if (cmd === 'p') {
    pegado = !pegado;
    console.log(pegado
      ? 'Sensor pegado: devuelve 4321.0 g fijo. Debería abrirse "sensor_pegado".'
      : 'Sensor normal otra vez.');
  }
});
