// Aviso en vivo del backend (/ws/web): no trae datos, solo dice que algo
// cambió para que las pantallas consulten en el acto en vez de esperar al
// siguiente polling. Si el WebSocket no está disponible, el polling sigue
// funcionando igual: esto solo acelera.
import { API_URL } from '../config.js';

const URL_WS = API_URL.replace(/^http/, 'ws') + '/ws/web';
const ESPERA_RECONEXION_MS = 3000;

const suscriptores = new Set();
let socket = null;

function conectar() {
  if (!API_URL || socket) return;
  try {
    socket = new WebSocket(URL_WS);
  } catch {
    return; // sin WebSocket: queda el polling
  }
  socket.onmessage = () => {
    for (const avisar of suscriptores) avisar();
  };
  socket.onclose = () => {
    socket = null;
    if (suscriptores.size) setTimeout(conectar, ESPERA_RECONEXION_MS);
  };
  socket.onerror = () => {
    try { socket?.close(); } catch { /* ya estaba cerrado */ }
  };
}

// Devuelve la función para darse de baja.
export function alCambiar(avisar) {
  suscriptores.add(avisar);
  conectar();
  return () => suscriptores.delete(avisar);
}
