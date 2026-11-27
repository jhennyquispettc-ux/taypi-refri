# Cliente WebSocket mínimo para MicroPython (RFC 6455).
# Solo implementa lo que usa el proyecto: texto, ping y cierre.
# El cliente debe enmascarar lo que envía; el servidor no enmascara.
#
# El tiempo de espera se fija en el socket de abajo, antes de envolverlo en TLS:
# el SSLSocket de MicroPython no tiene settimeout(). Tras el handshake queda sin
# bloqueo, así el bucle principal nunca se queda esperando.
import gc
import json
import socket
import struct
import time

try:
    import ssl
except ImportError:
    import ussl as ssl
try:
    from os import urandom
except ImportError:
    from uos import urandom
import ubinascii

LIMITE_TRAMA_MS = 3000


def _partir(url):
    """wss://host:puerto/ruta -> (segura, host, puerto, ruta)"""
    segura = url.startswith("wss://")
    resto = url.split("://", 1)[1]
    servidor, _, ruta = resto.partition("/")
    host, _, puerto = servidor.partition(":")
    return segura, host, int(puerto) if puerto else (443 if segura else 80), "/" + ruta


class WebSocket:
    def __init__(self, url, cabeceras=None, espera_s=10):
        gc.collect()  # el handshake TLS necesita memoria contigua
        self.segura, host, puerto, ruta = _partir(url)
        direccion = socket.getaddrinfo(host, puerto, 0, socket.SOCK_STREAM)[0][-1]
        self.raw = socket.socket()
        self.raw.settimeout(espera_s)
        self.raw.connect(direccion)
        self.sock = ssl.wrap_socket(self.raw, server_hostname=host) if self.segura else self.raw

        clave = ubinascii.b2a_base64(urandom(16)).strip().decode()
        lineas = [
            "GET %s HTTP/1.1" % ruta,
            "Host: %s" % host,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: %s" % clave,
            "Sec-WebSocket-Version: 13",
        ]
        for nombre, valor in (cabeceras or {}).items():
            lineas.append("%s: %s" % (nombre, valor))
        self.sock.write(("\r\n".join(lineas) + "\r\n\r\n").encode())

        respuesta = self._leer_cabeceras()
        if b"101" not in respuesta.split(b"\r\n", 1)[0]:
            self.cerrar()
            raise OSError("el servidor rechazó el WebSocket: %s" % respuesta[:60])

        self.raw.settimeout(0)  # sin bloqueo: read() devuelve None si no hay nada

    def _leer_cabeceras(self):
        datos = b""
        while b"\r\n\r\n" not in datos:
            trozo = self.sock.read(1)
            if not trozo:
                raise OSError("conexión cerrada durante el handshake")
            datos += trozo
            if len(datos) > 1024:
                raise OSError("cabeceras demasiado largas")
        return datos

    def _leer(self, n):
        """Lee n bytes de una trama ya empezada, esperando a que lleguen."""
        datos = b""
        fin = time.ticks_add(time.ticks_ms(), LIMITE_TRAMA_MS)
        while len(datos) < n:
            try:
                trozo = self.sock.read(n - len(datos))
            except OSError:
                trozo = None
            if trozo:
                datos += trozo
            elif trozo == b"":
                raise OSError("conexión cerrada")
            elif time.ticks_diff(fin, time.ticks_ms()) <= 0:
                raise OSError("trama incompleta")
            else:
                time.sleep_ms(5)
        return datos

    def _escribir(self, datos):
        enviados = 0
        fin = time.ticks_add(time.ticks_ms(), LIMITE_TRAMA_MS)
        while enviados < len(datos):
            try:
                n = self.sock.write(datos[enviados:])
            except OSError:
                n = None
            if n:
                enviados += n
            elif time.ticks_diff(fin, time.ticks_ms()) <= 0:
                raise OSError("no se pudo enviar la trama")
            else:
                time.sleep_ms(5)

    def _trama(self, carga, opcode=0x1):
        n = len(carga)
        cabecera = bytearray([0x80 | opcode])
        if n < 126:
            cabecera.append(0x80 | n)
        else:
            cabecera.append(0x80 | 126)
            cabecera.extend(struct.pack(">H", n))
        mascara = urandom(4)
        cabecera.extend(mascara)
        cuerpo = bytearray(carga)
        for i in range(n):
            cuerpo[i] ^= mascara[i % 4]
        return bytes(cabecera) + bytes(cuerpo)

    def enviar(self, objeto):
        """Manda un diccionario como JSON."""
        self._escribir(self._trama(json.dumps(objeto).encode()))

    def recibir(self):
        """Devuelve el próximo mensaje como diccionario, o None si no hay nada."""
        try:
            primero = self.sock.read(1)
        except OSError:
            return None
        if primero is None:
            return None
        if not primero:
            raise OSError("conexión cerrada")

        opcode = primero[0] & 0x0F
        largo = self._leer(1)[0] & 0x7F  # el servidor nunca enmascara
        if largo == 126:
            largo = struct.unpack(">H", self._leer(2))[0]
        elif largo == 127:
            raise OSError("mensaje demasiado largo")
        carga = self._leer(largo) if largo else b""

        if opcode == 0x9:                      # ping: se contesta pong
            self._escribir(self._trama(carga, 0xA))
            return None
        if opcode == 0x8:                      # cierre
            raise OSError("el servidor cerró la conexión")
        if opcode != 0x1:                      # pong u otros: se ignoran
            return None
        try:
            return json.loads(carga)
        except ValueError:
            return None

    def cerrar(self):
        try:
            self._escribir(self._trama(b"", 0x8))
        except Exception:
            pass
        try:
            self.sock.close()
        except Exception:
            pass
