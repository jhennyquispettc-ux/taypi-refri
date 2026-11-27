# Conexión con el backend: se abre una vez y se mantiene. Si se cae, reconecta.
import time
import config
from ws import WebSocket

ESPERA_REINTENTO_MS = 5000


class Nodo:
    def __init__(self):
        self.socket = None
        self._ultimo_intento = 0

    @property
    def conectado(self):
        return self.socket is not None

    def conectar(self):
        """Abre la conexión si hace falta. No reintenta más de una vez cada 5 s."""
        if self.socket:
            return True
        if time.ticks_diff(time.ticks_ms(), self._ultimo_intento) < ESPERA_REINTENTO_MS:
            return False
        self._ultimo_intento = time.ticks_ms()
        try:
            self.socket = WebSocket(config.WS_URL, {"x-device-key": config.DEVICE_KEY})
            print("Conectado al backend por WebSocket")
            return True
        except Exception as e:
            print("No se pudo conectar:", e)
            self.socket = None
            return False

    def enviar(self, mensaje):
        if not self.socket:
            return False
        try:
            self.socket.enviar(mensaje)
            return True
        except Exception as e:
            print("Se cortó al enviar:", e)
            self.caer()
            return False

    def recibir(self):
        if not self.socket:
            return None
        try:
            return self.socket.recibir()
        except Exception as e:
            print("Se cortó al recibir:", e)
            self.caer()
            return None

    def caer(self):
        try:
            self.socket.cerrar()
        except Exception:
            pass
        self.socket = None
