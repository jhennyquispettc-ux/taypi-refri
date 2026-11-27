// Canal WebSocket del nodo: una sola conexión abierta en lugar de un POST por
// segundo. Evita el handshake TLS de cada envío y permite avisarle al nodo
// apenas cambia el turno, sin esperar a su próxima lectura.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import {
  registrarLectura, registrarApertura, registrarCorte, registrarCierre,
  expirarTurnos, turnoActivo,
} from './turnos.js';

const eventos = { apertura: registrarApertura, corte: registrarCorte, cierre: registrarCierre };

let nodo = null; // hay un solo refrigerador

function autorizado(req, clave) {
  const recibida = Buffer.from(String(req.headers['x-device-key'] ?? ''));
  const esperada = Buffer.from(clave);
  return recibida.length === esperada.length && crypto.timingSafeEqual(recibida, esperada);
}

function enviar(socket, mensaje) {
  if (socket?.readyState === 1) socket.send(JSON.stringify(mensaje));
}

const botellasValidas = (valor) => Number.isInteger(valor) && valor >= 0 && valor <= 100;
const numeroOpcional = (valor) => (valor === null || valor === undefined ? null : Number(valor));

export function montarWebSocket(servidor, config) {
  const wss = new WebSocketServer({ server: servidor, path: '/ws/dispositivo' });

  wss.on('connection', (socket, req) => {
    if (!autorizado(req, config.deviceKey)) {
      socket.close(4001, 'Dispositivo no autorizado');
      return;
    }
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
          if (m.botellas !== null && !botellasValidas(m.botellas)) return;
          const estado = await registrarLectura({
            botellas: m.botellas ?? null,
            temperatura: numeroOpcional(m.temperatura),
            humedad: numeroOpcional(m.humedad),
            puerta_abierta: Boolean(m.puerta),
          });
          enviar(socket, { t: 'estado', ...estado });
        } else if (eventos[m.t]) {
          if (!botellasValidas(m.botellas)) return;
          const r = await eventos[m.t](m.botellas);
          enviar(socket, { t: 'ack', de: m.t, ...r });
        }
      } catch (e) {
        console.error('WebSocket del nodo:', e.message);
      }
    });

    socket.on('close', () => {
      if (nodo === socket) nodo = null;
      console.log('Nodo desconectado');
    });
    socket.on('error', () => {});
  });

  return wss;
}

// La web acaba de asignar un turno: se le avisa al nodo en el acto para que
// suelte la cerradura, sin esperar a su próxima lectura.
export async function avisarEstado() {
  if (!nodo) return;
  await expirarTurnos();
  const t = await turnoActivo();
  enviar(nodo, {
    t: 'estado',
    turno: Boolean(t?.usuario_id),
    estado: t?.estado ?? 'libre',
    sin_usuario: Boolean(t && !t.usuario_id),
  });
}

export function nodoConectado() {
  return nodo?.readyState === 1;
}
