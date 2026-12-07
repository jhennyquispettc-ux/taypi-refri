# =====================================================================
# Taypi Refri - Configuración del ESP32
# Sube este archivo a la placa junto con los demás (Thonny).
# =====================================================================

# --- WiFi -------------------------------------------------------------
WIFI_SSID = "TECNO SPARK 20"
WIFI_PASSWORD = "123456789"

# --- Backend (Express en Render) --------------------------------------
# Canal principal: una sola conexión WebSocket abierta. Evita el handshake TLS
# de cada envío y permite que el backend avise del turno al instante.
WS_URL = "wss://taypi-refri.onrender.com/ws/dispositivo"
# Solo lo usa main_http.py, el respaldo por HTTP
API_URL = "https://taypi-refri.onrender.com/api/dispositivo"
DEVICE_KEY = "492a2e20084078edd6d608e2"  # igual a DEVICE_KEY de backend/.env

# --- Pines (ESP32 DevKit V1) ------------------------------------------
PIN_HX711_DT = 16    # marcado RX2 en la placa
PIN_HX711_SCK = 4
PIN_PUERTA = 27      # MC-31: un cable al pin, el otro a GND (PULL_UP interno)
PIN_DHT22 = 15
PIN_LED_VERDE = 25
PIN_LED_ROJO = 26
PIN_ZUMBADOR = 32    # módulo zumbador ACTIVO de 3,3 V (3 pines): VCC a 3V3, GND a GND, I/O acá

# Valor del pin del MC-31 con la puerta CERRADA. Verifícalo con prueba_sensores.py
PUERTA_CERRADA_VALOR = 0

# --- Calibración de la balanza -----------------------------------------
# Física de esta celda de carga. Se queda en la placa: no cambia si cambia
# la bebida que se vende.
OFFSET = 19015.3744
ESCALA = 107.66404

# RESPALDO solamente. El peso de una unidad es una regla de negocio y vive en
# la tabla productos: se configura desde la web y surte efecto en la siguiente
# lectura, sin reprogramar el ESP32. Este valor se usa únicamente si el
# backend no tiene ningún producto activo.
PESO_BOTELLA = 362.03836  # gramos

# --- Tiempos ----------------------------------------------------------
INTERVALO_LECTURA_MS = 1000     # lectura enviada al backend
INTERVALO_DHT_MS = 5000         # el DHT22 necesita >= 2 s entre lecturas
SEGUNDOS_CORTE = 120            # puerta abierta: a los 2 min se envía el corte
DEBOUNCE_PUERTA_MS = 80
TIMEOUT_ESTABILIZAR_MS = 4000   # tope para que la balanza se asiente
MARGEN_ESTABLE_G = 15           # gramos de variación admitidos entre 3 lecturas seguidas
HTTP_TIMEOUT_S = 5

# --- Cerradura (relé + solenoide de 12 V) -----------------------------
PIN_CERRADURA = 33
# El módulo lleva optoacoplador y se activa con 0. Va alimentado desde 3V3, no
# desde VIN: a 5 V el optoacoplador nunca apaga del todo y el relé se queda pegado.
# El pin va en colector abierto, con 0 conduce y con 1 queda al aire.
RELE_ACTIVO_EN = 0
MS_PULSO_CERRADURA = 1500    # el solenoide no debe pasar de unos segundos con corriente
MS_ESPERA_PULSO = 3000       # descanso entre pulsos, para que no se caliente
REINTENTOS_CERRADURA = 2     # pulsos extra si el sensor no detecta la puerta abierta

# --- Zumbador (alarma local) -------------------------------------------
# Dos situaciones distintas merecen dos sonidos distintos:
#   AVISO  -> la puerta quedó abierta. Casi siempre es un olvido, así que dos
#             pitidos cortos cada 3 s bastan para que alguien la cierre.
#   ALARMA -> apertura sin turno, o puerta abierta pasado el corte. Sonido
#             sostenido, porque acá sí hace falta que alguien venga.
SEGUNDOS_AVISO_PUERTA = 30   # desde que se abrió: a los 30 s empieza el aviso
MS_ALARMA_MAXIMA = 60000     # tope por episodio (ver abajo)
# El tope existe por fatiga de alarma: un zumbador que suena sin parar lo
# terminan tapando con cinta, y entonces no protege nada. Se corta solo al
# minuto y se rearma cuando la causa desaparece o cuando empeora.
