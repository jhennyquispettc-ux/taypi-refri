// Canales WebSocket del sistema.
//
// /ws/dispositivo  el nodo. Una sola conexión abierta en lugar de un POST por
//                  segundo: evita el handshake TLS de cada envío y permite
//                  avisarle del turno sin esperar a su próxima lectura.
// /ws/web          los navegadores. No lleva datos, solo avisa "algo cambió"
//                  para que la web consulte en el acto. Los datos siguen
//                  viajando por /api/estado, que ya pide el token.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import {
  registrarLectura, registrarApertura, registrarCorte, registrarCierre,
  expirarTurnos, turnoActivo,
} from './turnos.js';
import { resolverConteo } from './productos.js';

const eventos = { apertura: registrarApertura, corte: registrarCorte, cierre: registrarCierre };

let nodo = null;            // hay un solo refrigerador
let taraPendiente = null;   // quien está esperando la confirmación de una tara
const webs = new Set(); // navegadores abiertos
let firma = null;       // último estado avisado, para no repetir avisos

function autorizado(req, clave) {
  const recibida = Buffer.from(String(req.headers['x-device-key'] ?? ''));
  const esperada = Buffer.from(clave);
  return recibida.length === esperada.length && crypto.timingSafeEqual(recibida, esperada);
}

function enviar(socket, mensaje) {
  if (socket?.readyState === 1) socket.send(JSON.stringify(mensaje));
}

// Despierta a las webs abiertas: vuelven a pedir /api/estado enseguida.
function avisarWeb() {
  for (const web of webs) enviar(web, { t: 'cambio' });
}

// Solo avisa si el estado del turno cambió de verdad (la lectura llega cada 1 s).
function avisarWebSiCambio(estado) {
  const nueva = `${estado.estado}|${estado.turno}|${estado.sin_usuario}`;
  if (nueva === firma) return;
  firma = nueva;
  avisarWeb();
}

const botellasValidas = (valor) => Number.isInteger(valor) && valor >= 0 && valor <= 100;
const numeroOpcional = (valor) => (valor === null || valor === undefined ? null : Number(valor));

// Los gramos pueden venir negativos y se aceptan igual: un cero corrido es
// justo lo que el autodiagnóstico tiene que poder ver. Descartarlos por
// "imposibles" sería borrar la evidencia de la falla.
const gramosOpcional = (valor) => {
  const n = Number(valor);
  return Number.isFinite(n) && n > -5000 && n < 50000 ? n : null;
};

function atenderNodo(socket) {
  nodo = socket;
  console.log('Nodo conectado por WebSocket');

  socket.on('message', async (datos) => {
    let m;
    try {
      m = JSON.parse(datos);
    } catch {
      return;
    }
    try {
      if (m.t === 'lectura') {
        if (m.botellas !== null && m.botellas !== undefined && !botellasValidas(m.botellas)) return;
        const estado = await registrarLectura({
          gramos: gramosOpcional(m.gramos),
          botellas: m.botellas ?? null,
          temperatura: numeroOpcional(m.temperatura),
          humedad: numeroOpcional(m.humedad),
          puerta_abierta: Boolean(m.puerta),
        });
        enviar(socket, { t: 'estado', ...estado });
        avisarWebSiCambio(estado);
      } else if (eventos[m.t]) {
        // El conteo del evento se calcula con el peso del producto configurado.
        // Lo que manda el nodo se usa solo como respaldo si no hay gramos.
        const { botellas } = await resolverConteo(
          gramosOpcional(m.gramos),
          botellasValidas(m.botellas) ? m.botellas : null,
        );
        if (!botellasValidas(botellas)) return;
        const r = await eventos[m.t](botellas);
        enviar(socket, { t: 'ack', de: m.t, ...r });
        avisarWeb(); // cambió la cuenta de botellas
      } else if (m.t === 'tara_ok') {
        // El nodo rehizo su cero. Quien pidió la tara está esperando este
        // mensaje para poder decir cuánto marcaba antes y cuánto marca ahora.
        if (taraPendiente) taraPendiente(m);
        avisarWeb();
      }
    } catch (e) {
      console.error('WebSocket del nodo:', e.message);
    }
  });

  socket.on('close', () => {
    if (nodo === socket) nodo = null;
    console.log('Nodo desconectado');
    avisarWeb();
  });
  socket.on('error', () => {});
}

export function montarWebSocket(servidor, config) {
  // noServer: el enrutado por ruta lo hacemos aquí, con un solo listener
  const wssNodo = new WebSocketServer({ noServer: true });
  const wssWeb = new WebSocketServer({ noServer: true });

  wssNodo.on('connection', (socket, req) => {
    if (!autorizado(req, config.deviceKey)) {
      socket.close(4001, 'Dispositivo no autorizado');
      return;
    }
    atenderNodo(socket);
  });

  wssWeb.on('connection', (socket) => {
    webs.add(socket);
    socket.on('close', () => webs.delete(socket));
    socket.on('error', () => webs.delete(socket));
  });

  servidor.on('upgrade', (req, socket, head) => {
    const ruta = (req.url ?? '').split('?')[0];
    const destino = ruta === '/ws/dispositivo' ? wssNodo : ruta === '/ws/web' ? wssWeb : null;
    if (!destino) return socket.destroy();
    destino.handleUpgrade(req, socket, head, (ws) => destino.emit('connection', ws, req));
  });
}

// La web acaba de asignar un turno: se avisa al nodo para que suelte la
// cerradura, y a las demás pantallas para que se actualicen.
export async function avisarEstado() {
  await expirarTurnos();
  const t = await turnoActivo();
  const estado = {
    turno: Boolean(t?.usuario_id),
    estado: t?.estado ?? 'libre',
    sin_usuario: Boolean(t && !t.usuario_id),
  };
  if (nodo) enviar(nodo, { t: 'estado', ...estado });
  firma = `${estado.estado}|${estado.turno}|${estado.sin_usuario}`;
  avisarWeb();
}

export function nodoConectado() {
  return nodo?.readyState === 1;
}

// La web pidió rehacer el cero de la balanza. Se le manda la orden al nodo y
// se espera su confirmación en la misma petición: así la respuesta puede decir
// cuánto marcaba antes, que es la prueba de que la tara sirvió para algo.
// Si el nodo no contesta, la promesa falla y la web lo dice; no se simula un
// éxito, porque el cero es justo lo que no se puede dar por supuesto.
export function pedirTara(esperaMs = 8000) {
  if (!nodoConectado()) return Promise.reject(new Error('El nodo no está conectado'));
  if (taraPendiente) return Promise.reject(new Error('Ya hay una tara en curso'));
  return new Promise((resolve, reject) => {
    const vencimiento = setTimeout(() => {
      taraPendiente = null;
      reject(new Error('El nodo recibió la orden pero no confirmó la tara'));
    }, esperaMs);
    vencimiento.unref?.();   // que un temporizador no deje el proceso vivo
    taraPendiente = (mensaje) => {
      clearTimeout(vencimiento);
      taraPendiente = null;
      resolve(mensaje);
    };
    enviar(nodo, { t: 'tara' });
  });
}
