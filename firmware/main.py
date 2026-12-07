# =====================================================================
# Taypi Refri - Programa principal del ESP32 (MicroPython)
#
# Una sola conexión WebSocket con el backend, siempre abierta. Cada 1 s se
# manda una lectura (gramos, temperatura, humedad, puerta) y el backend
# avisa del turno en cuanto cambia, sin esperar a la siguiente lectura.
#
# El nodo MIDE y el backend INTERPRETA: se mandan los gramos y el conteo de
# unidades lo calcula el servidor con el peso del producto configurado. El
# conteo que va en cada mensaje es solo un respaldo, para el caso de que no
# haya producto activo en la base. Así cambiar de bebida es una pantalla en la
# web y no una reprogramación de la placa.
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
from sensores import Balanza, Puerta, Clima, Leds, Cerradura, Zumbador, modo_alarma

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
zumbador = Zumbador()
nodo = Nodo()

pendientes = []            # eventos por confirmar: (tipo, gramos, botellas_respaldo)
enviado_en = 0             # cuándo se mandó el primer pendiente
sin_usuario = False        # el backend avisa que la puerta se abrió sin turno
estado = "libre"           # libre | pendiente | abierto
abierta = False
t_abierta = 0
corte_enviado = False
gramos_cerrada, botellas_cerrada = balanza.medida_estable()
gramos_actuales = gramos_cerrada
botellas_actuales = botellas_cerrada
ultimas_cerrada = []       # gramos con la puerta cerrada, para dar el peso por asentado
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


def hacer_tara():
    """La web pidió rehacer el cero de la balanza.

    Que el estante esté vacío lo comprueba el backend antes de mandar la orden:
    acá no hay forma de saberlo, porque "vacío" es justo lo que se está por
    definir. Tarda un par de segundos (20 lecturas del HX711) y eso frena el
    bucle; se acepta porque el backend no manda la orden con un turno activo,
    así que no hay nadie esperando que se abra la puerta.
    """
    antes, offset, guardado = balanza.tarar()
    ahora = balanza.gramos(10)
    print("Tara: marcaba %.1f g, ahora %.1f g (offset %.4f)" % (antes, ahora, offset))
    nodo.enviar({"t": "tara_ok", "antes": antes, "ahora": ahora,
                 "offset": offset, "guardado": guardado})


def procesar_entrantes():
    """Mensajes del backend. Llega el estado del turno y la confirmación de eventos."""
    for _ in range(5):     # como mucho 5 por vuelta, para no bloquear el bucle
        m = nodo.recibir()
        if m is None:
            return
        if m.get("t") == "estado":
            aplicar_estado(m)
        elif m.get("t") == "tara":
            hacer_tara()
        elif m.get("t") == "ack" and pendientes and m.get("de") == pendientes[0][0]:
            print("<-", m)
            if m.get("de") == "cierre" and m.get("identificado") and m.get("sacadas", 0) > 0:
                leds.confirmar()
            pendientes.pop(0)


print("Taypi Refri iniciando.", round(gramos_cerrada, 1), "g =", botellas_cerrada, "unidades (respaldo)")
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
            pendientes.append(("apertura", gramos_cerrada, botellas_cerrada))
            enviado_en = 0
            print("Puerta ABIERTA, había", round(gramos_cerrada, 1), "g")

        elif not ahora_abierta and abierta:
            abierta = False
            gramos_cerrada, botellas_cerrada = balanza.medida_estable()
            gramos_actuales = gramos_cerrada
            botellas_actuales = botellas_cerrada
            ultimas_cerrada = []
            pendientes.append(("cierre", gramos_cerrada, botellas_cerrada))
            enviado_en = 0
            print("Puerta CERRADA, quedan", round(gramos_cerrada, 1), "g")

        elif abierta and not corte_enviado and vencido(t_abierta, config.SEGUNDOS_CORTE * 1000):
            corte_enviado = True
            g, b = balanza.medida_estable(5000)
            pendientes.append(("corte", g, b))
            enviado_en = 0
            print("Corte automático a los 2 min")

        # --- Eventos: se reenvían hasta que el backend los confirma ---
        if pendientes and nodo.conectado and vencido(enviado_en, 3000):
            tipo, gramos, botellas = pendientes[0]
            if nodo.enviar({"t": tipo, "gramos": round(gramos, 1), "botellas": botellas}):
                enviado_en = time.ticks_ms()
                print("->", tipo, round(gramos, 1), "g")

        # --- Cerradura: reintentos si la puerta no llegó a abrirse ----
        if estado == "pendiente" and not abierta and cerradura.reintentar():
            cerradura.abrir()

        # --- Lectura periódica ----------------------------------------
        if vencido(t_lectura, config.INTERVALO_LECTURA_MS):
            t_lectura = time.ticks_ms()
            gramos_actuales = balanza.gramos()
            botellas_actuales = balanza.contar(gramos_actuales)
            if not abierta:
                # Solo se acepta como "antes" un peso que se repitió estable
                # 3 veces seguidas, dentro del margen en gramos.
                ultimas_cerrada = (ultimas_cerrada + [gramos_actuales])[-3:]
                if (len(ultimas_cerrada) == 3
                        and max(ultimas_cerrada) - min(ultimas_cerrada) <= config.MARGEN_ESTABLE_G):
                    gramos_cerrada = sorted(ultimas_cerrada)[1]
                    botellas_cerrada = balanza.contar(gramos_cerrada)
            nodo.enviar({
                "t": "lectura",
                "gramos": round(gramos_actuales, 1),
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

        # --- Zumbador: la alarma local --------------------------------
        # La regla de cuándo suena cada cosa vive en sensores.modo_alarma(),
        # que es una función pura y está cubierta por test_firmware.py.
        ms_abierta = time.ticks_diff(time.ticks_ms(), t_abierta) if abierta else 0
        zumbador.pedir(modo_alarma(abierta, sin_usuario, ms_abierta))
        zumbador.actualizar()

    except Exception as e:
        # El nodo sigue vivo: se corta la conexión para que se rehaga sola.
        # El zumbador se calla porque con el programa en falla no se puede
        # afirmar que haya una alarma real; la vuelta siguiente lo redecide.
        print("Error en el bucle:", e)
        cerradura.reposo()
        zumbador.callar()
        nodo.caer()
        time.sleep_ms(500)

    time.sleep_ms(20)
