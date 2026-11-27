# Conexión WiFi con mensajes claros del motivo de falla
import network
import time
import config

wlan = network.WLAN(network.STA_IF)

_MOTIVOS = {
    getattr(network, "STAT_NO_AP_FOUND", 201): "no se encontró la red (¿nombre mal escrito o hotspot en 5 GHz? usa 2.4 GHz)",
    getattr(network, "STAT_WRONG_PASSWORD", 202): "contraseña incorrecta",
    getattr(network, "STAT_ASSOC_FAIL", 203): "el router/celular rechazó la conexión",
    getattr(network, "STAT_HANDSHAKE_TIMEOUT", 204): "tiempo agotado (¿contraseña incorrecta?)",
    getattr(network, "STAT_BEACON_TIMEOUT", 200): "señal perdida",
}


def motivo():
    return _MOTIVOS.get(wlan.status(), "estado %s" % wlan.status())


def reconectar():
    """Fuerza una reconexión (cuando hay WiFi pero no llega nada al backend)."""
    print("Reconectando WiFi...")
    try:
        wlan.disconnect()
    except OSError:
        pass
    time.sleep_ms(500)
    return conectar(10000)


def conectar(espera_ms=15000):
    """Conecta si no lo está. Devuelve True si quedó conectado."""
    wlan.active(True)
    if wlan.isconnected():
        return True
    if wlan.status() == getattr(network, "STAT_CONNECTING", 1001):
        return False  # ya está intentando: no se vuelve a llamar a connect()
    try:
        wlan.disconnect()
    except OSError:
        pass
    print("Conectando a '%s'..." % config.WIFI_SSID)
    try:
        wlan.connect(config.WIFI_SSID, config.WIFI_PASSWORD)
    except OSError as e:
        print("WiFi:", e)
        return False
    inicio = time.ticks_ms()
    while not wlan.isconnected() and time.ticks_diff(time.ticks_ms(), inicio) < espera_ms:
        if wlan.status() != getattr(network, "STAT_CONNECTING", 1001):
            break  # falló: no tiene sentido seguir esperando
        time.sleep_ms(200)
    if wlan.isconnected():
        # El DNS de los hotspots de celular falla seguido (error -202): usamos el de Google
        ip, mascara, puerta_enlace, _ = wlan.ifconfig()
        try:
            network.ipconfig(dns="8.8.8.8")  # MicroPython 1.23+: solo cambia el DNS
        except (AttributeError, TypeError, ValueError):
            wlan.ifconfig((ip, mascara, puerta_enlace, "8.8.8.8"))  # versiones antiguas
        print("WiFi conectado:", ip)
        return True
    print("WiFi NO conectado:", motivo())
    return False

