// Simulador del ESP32 por WebSocket: mantiene una sola conexión abierta,
// manda lecturas cada 5 s y recibe el estado del turno en cuanto cambia.
// Sirve para probar el canal sin hardware.
//
// Uso: node --env-file=.env scripts/simular-ws.mjs [URL_WS]
//   URL por defecto: ws://localhost:3000/ws/dispositivo
// Comandos: a = abrir puerta | c <n> = cerrar con n botellas | k <n> = corte | q = salir
import readline from 'node:readline';
import { WebSocket } from 'ws';

const URL = process.argv[2] ?? 'ws://localhost:3000/ws/dispositivo';
const KEY = process.env.DEVICE_KEY;
if (!KEY) { console.error('Falta DEVICE_KEY en .env'); process.exit(1); }

let botellas = 12;
let abierta = false;
let socket = null;

function enviar(mensaje) {
  if (socket?.readyState === 1) socket.send(JSON.stringify(mensaje));
  else console.error('Sin conexión');
}

function conectar() {
  socket = new WebSocket(URL, { headers: { 'x-device-key': KEY } });

  socket.on('open', () => console.log('Conectado a', URL));

  socket.on('message', (datos) => {
    const m = JSON.parse(datos);
    if (m.t === 'estado') {
      const led = m.sin_usuario ? 'rojo parpadea' : m.turno ? 'VERDE' : 'rojo';
      console.log(`estado: ${m.estado} | LED ${led}${m.estado === 'pendiente' ? ' | CERRADURA: pulso' : ''}`);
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
    botellas,
    temperatura: +(4.5 + Math.random()).toFixed(1),
    humedad: +(55 + Math.random() * 8).toFixed(1),
    puerta: abierta,
  });
}, 5000);

const rl = readline.createInterface({ input: process.stdin });
console.log('Comandos: a | c <n> | k <n> | q');
rl.on('line', (linea) => {
  const [cmd, n] = linea.trim().split(/\s+/);
  if (cmd === 'q') process.exit(0);
  if (cmd === 'a') { abierta = true; enviar({ t: 'apertura', botellas }); }
  if (cmd === 'k') { botellas = Number(n ?? botellas); enviar({ t: 'corte', botellas }); }
  if (cmd === 'c') {
    botellas = Number(n ?? botellas);
    abierta = false;
    enviar({ t: 'cierre', botellas });
  }
});
