# =====================================================================
# Taypi Refri - Programa principal del ESP32 (MicroPython)
#
# Una sola conexión WebSocket con el backend, siempre abierta. Cada 1 s se
# manda una lectura (botellas, temperatura, humedad, puerta) y el backend
# avisa del turno en cuanto cambia, sin esperar a la siguiente lectura.
#
# Eventos (se reintentan hasta que el backend los confirma, en orden):
#   apertura -> botellas que había con la puerta cerrada
#   corte    -> si la puerta sigue abierta a los 2 min (se cobra lo sacado)
#   cierre   -> botellas al cerrar (se cobra lo que falte y se libera)
#
# Cerradura: cuando llega el estado "pendiente", el relé da un pulso y el
# solenoide suelta el pestillo.
#
# El bucle está protegido: un error se imprime y el programa sigue. Antes
# cualquier excepción mataba el nodo y el watchdog reiniciaba la placa.
#
# Respaldo: si el WebSocket diera problemas, subir main_http.py como main.py
# y se vuelve al envío por HTTP.
# =====================================================================
import time
import machine
from machine import WDT
import config
import wifi
from nodo import Nodo
from sensores import Balanza, Puerta, Clima, Leds, Cerradura

print("Taypi Refri: iniciando...")
wlan = wifi.wlan
print("WiFi:", "conectado " + wlan.ifconfig()[0] if wlan.isconnected() else "SIN CONEXIÓN: " + wifi.motivo())
print("Backend:", config.WS_URL)
print("Midiendo la balanza (hasta 10 s)...")
balanza = Balanza()
puerta = Puerta()
clima = Clima()
leds = Leds()
cerradura = Cerradura()
nodo = Nodo()

pendientes = []            # eventos por confirmar: (tipo, botellas)
enviado_en = 0             # cuándo se mandó el primer pendiente
sin_usuario = False        # el backend avisa que la puerta se abrió sin turno
estado = "libre"           # libre | pendiente | abierto
abierta = False
t_abierta = 0
corte_enviado = False
botellas_cerrada = balanza.botellas_estables()
botellas_actuales = botellas_cerrada
ultimas_cerrada = []
t_lectura = t_dht = t_wifi = 0


def vencido(t, intervalo_ms):
    return time.ticks_diff(time.ticks_ms(), t) >= intervalo_ms


def aplicar_estado(m):
    """Estado del turno recién llegado: LED y, si toca, soltar la cerradura."""
    global sin_usuario, estado
    sin_usuario = m.get("sin_usuario", False)
    leds.modo = Leds.TURNO if m.get("turno") else Leds.LIBRE
    anterior, estado = estado, m.get("estado", "libre")
    if estado == "pendiente" and anterior != "pendiente" and not abierta:
        cerradura.reposo()
        cerradura.abrir()
        print("Turno asignado: chapa liberada")
    elif estado != "pendiente":
        cerradura.pulsos = 0


def procesar_entrantes():
    """Mensajes del backend. Llega el estado del turno y la confirmación de eventos."""
    for _ in range(5):     # como mucho 5 por vuelta, para no bloquear el bucle
        m = nodo.recibir()
        if m is None:
            return
        if m.get("t") == "estado":
            aplicar_estado(m)
        elif m.get("t") == "ack" and pendientes and m.get("de") == pendientes[0][0]:
            print("<-", m)
            if m.get("de") == "cierre" and m.get("identificado") and m.get("sacadas", 0) > 0:
                leds.confirmar()
            pendientes.pop(0)


print("Taypi Refri iniciando. Botellas:", botellas_cerrada)
clima.leer()
wdt = WDT(timeout=30000)   # reinicia la placa si el programa se cuelga

while True:
    wdt.feed()
    try:
        # --- Conexión ------------------------------------------------
        if wlan.isconnected():
            nodo.conectar()
        elif vencido(t_wifi, 15000):
            wifi.conectar(8000)
            t_wifi = time.ticks_ms()

        procesar_entrantes()
        ahora_abierta = puerta.abierta()

        # --- Cambios de la puerta ------------------------------------
        if ahora_abierta and not abierta:
            abierta = True
            t_abierta = time.ticks_ms()
            corte_enviado = False
            pendientes.append(("apertura", botellas_cerrada))
            enviado_en = 0
            print("Puerta ABIERTA, había", botellas_cerrada)

        elif not ahora_abierta and abierta:
            abierta = False
            botellas_cerrada = balanza.botellas_estables()
            botellas_actuales = botellas_cerrada
            ultimas_cerrada = []
            pendientes.append(("cierre", botellas_cerrada))
            enviado_en = 0
            print("Puerta CERRADA, quedan", botellas_cerrada)

        elif abierta and not corte_enviado and vencido(t_abierta, config.SEGUNDOS_CORTE * 1000):
            corte_enviado = True
            pendientes.append(("corte", balanza.botellas_estables(5000)))
            enviado_en = 0
            print("Corte automático a los 2 min")

        # --- Eventos: se reenvían hasta que el backend los confirma ---
        if pendientes and nodo.conectado and vencido(enviado_en, 3000):
            tipo, botellas = pendientes[0]
            if nodo.enviar({"t": tipo, "botellas": botellas}):
                enviado_en = time.ticks_ms()
                print("->", tipo, botellas)

        # --- Cerradura: reintentos si la puerta no llegó a abrirse ----
        if estado == "pendiente" and not abierta and cerradura.reintentar():
            cerradura.abrir()

        # --- Lectura periódica ----------------------------------------
        if vencido(t_lectura, config.INTERVALO_LECTURA_MS):
            t_lectura = time.ticks_ms()
            botellas_actuales = balanza.botellas()
            if not abierta:
                # Solo se acepta como "antes" un conteo repetido 3 veces seguidas
                ultimas_cerrada = (ultimas_cerrada + [botellas_actuales])[-3:]
                if len(ultimas_cerrada) == 3 and ultimas_cerrada[0] == ultimas_cerrada[1] == ultimas_cerrada[2]:
                    botellas_cerrada = botellas_actuales
            nodo.enviar({
                "t": "lectura",
                "botellas": botellas_actuales,
                "temperatura": clima.temperatura,
                "humedad": clima.humedad,
                "puerta": abierta,
            })

        if vencido(t_dht, config.INTERVALO_DHT_MS):
            t_dht = time.ticks_ms()
            clima.leer()

        # --- LEDs -----------------------------------------------------
        if not nodo.conectado:
            leds.modo = Leds.OFFLINE
        elif abierta and sin_usuario:
            leds.modo = Leds.SIN_TURNO
        leds.actualizar()

    except Exception as e:
        # El nodo sigue vivo: se corta la conexión para que se rehaga sola
        print("Error en el bucle:", e)
        cerradura.reposo()
        nodo.caer()
        time.sleep_ms(500)

    time.sleep_ms(20)
