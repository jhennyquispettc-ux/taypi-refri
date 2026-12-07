# Sensores y LEDs del refrigerador
from machine import Pin
import time
import dht
import config
from hx711 import HX711


class Balanza:
    """Celda de carga + HX711.

    Esta clase mide GRAMOS. El conteo de unidades lo hace el backend con el
    peso del producto configurado en la base de datos: el peso de una unidad
    es una regla de negocio y no puede vivir quemada en la placa, porque
    cambiar de bebida exigiría reprogramar el ESP32.

    PESO_BOTELLA se conserva solo como respaldo, para los casos en que el
    backend no tenga producto activo todavía.
    """

    def __init__(self):
        self.hx = HX711(config.PIN_HX711_DT, config.PIN_HX711_SCK)
        # Calibración fija: puede reiniciar con botellas encima sin hacer tara.
        # Esto sí se queda acá: es física de esta celda, no del negocio.
        self.hx.offset = config.OFFSET
        self.hx.escala = config.ESCALA

    def gramos(self, n=5):
        return self.hx.gramos(n)

    def contar(self, gramos):
        """Conteo de respaldo con el peso quemado. El que vale lo calcula el backend."""
        return max(0, round(gramos / config.PESO_BOTELLA))

    def botellas(self, n=5):
        return self.contar(self.gramos(n))

    def medida_estable(self, timeout_ms=config.TIMEOUT_ESTABILIZAR_MS):
        """Espera a que el peso se quede quieto. Devuelve (gramos, conteo_respaldo).

        Esperar es lo que evita cobrar por una mano moviéndose dentro del
        refrigerador. Antes se exigían 3 conteos enteros iguales; ahora se
        comparan los gramos, que es más sensible y además no depende de qué
        producto esté configurado.

        De las 3 medidas aceptadas se devuelve la del medio: descarta de una
        vez la más alta y la más baja.
        """
        ultimas = []
        inicio = time.ticks_ms()
        while time.ticks_diff(time.ticks_ms(), inicio) < timeout_ms:
            ultimas = (ultimas + [self.gramos()])[-3:]
            if len(ultimas) == 3 and max(ultimas) - min(ultimas) <= config.MARGEN_ESTABLE_G:
                g = sorted(ultimas)[1]
                return g, self.contar(g)
        if not ultimas:
            g = self.gramos()
        else:
            g = sorted(ultimas)[len(ultimas) // 2]
        return g, self.contar(g)

    def botellas_estables(self, timeout_ms=config.TIMEOUT_ESTABILIZAR_MS):
        """Solo el conteo. Lo usa el respaldo por HTTP (main_http.py)."""
        return self.medida_estable(timeout_ms)[1]


class Puerta:
    """Sensor magnético MC-31 con antirrebote."""

    def __init__(self):
        self.pin = Pin(config.PIN_PUERTA, Pin.IN, Pin.PULL_UP)
        self._estable = self.pin.value()
        self._candidato = self._estable
        self._t = time.ticks_ms()

    def abierta(self):
        valor = self.pin.value()
        ahora = time.ticks_ms()
        if valor != self._candidato:
            self._candidato = valor
            self._t = ahora
        elif valor != self._estable and time.ticks_diff(ahora, self._t) >= config.DEBOUNCE_PUERTA_MS:
            self._estable = valor
        return self._estable != config.PUERTA_CERRADA_VALOR


class Clima:
    """DHT22: temperatura y humedad dentro del refrigerador."""

    def __init__(self):
        self.sensor = dht.DHT22(Pin(config.PIN_DHT22))
        self.temperatura = None
        self.humedad = None

    def leer(self):
        try:
            self.sensor.measure()
            self.temperatura = round(self.sensor.temperature(), 1)
            self.humedad = round(self.sensor.humidity(), 1)
        except OSError as e:
            print("DHT22 sin respuesta:", e)  # se conserva la última lectura


class Leds:
    """Verde fijo: tienes turno, abre.     Rojo fijo: libre / en uso por otro.
    Rojo parpadeando: puerta abierta sin turno.   Ambos parpadeando: sin conexión.
    Verde parpadea: retiro registrado."""

    LIBRE, TURNO, SIN_TURNO, OFFLINE = range(4)

    def __init__(self):
        self.verde = Pin(config.PIN_LED_VERDE, Pin.OUT)
        self.rojo = Pin(config.PIN_LED_ROJO, Pin.OUT)
        self.modo = self.LIBRE
        self._confirmar_hasta = 0

    def confirmar(self):
        self._confirmar_hasta = time.ticks_add(time.ticks_ms(), 1200)

    def actualizar(self):
        ahora = time.ticks_ms()
        fase = (ahora // 300) % 2
        if time.ticks_diff(self._confirmar_hasta, ahora) > 0:
            verde, rojo = fase, 0
        elif self.modo == self.OFFLINE:
            verde, rojo = fase, fase
        elif self.modo == self.SIN_TURNO:
            verde, rojo = 0, fase
        elif self.modo == self.TURNO:
            verde, rojo = 1, 0
        else:
            verde, rojo = 0, 1
        self.verde.value(verde)
        self.rojo.value(rojo)


class Zumbador:
    """Zumbador ACTIVO: suena con 1 y calla con 0.

    Activo quiere decir que trae su propio oscilador y su transistor en la
    plaquita, así que el ESP32 no genera el tono: solo lo habilita, igual que
    un LED. Por eso va directo al pin, sin relé y sin amplificador.

    Los patrones no bloquean. actualizar() se llama en cada vuelta del bucle y
    decide el valor del pin según el tiempo transcurrido. Nunca usa sleep,
    porque el bucle tiene que seguir atendiendo la puerta y la conexión: un
    sleep acá dejaría de leer el sensor justo cuando más importa.

    Tope por episodio: ver MS_ALARMA_MAXIMA en config.py.
    """

    CALLADO, AVISO, ALARMA = range(3)

    def __init__(self):
        self.pin = Pin(config.PIN_ZUMBADOR, Pin.OUT, value=0)
        self.modo = self.CALLADO
        self._desde = time.ticks_ms()
        self._agotado = False      # ya se cumplió el tope de este episodio

    def pedir(self, modo):
        """Estado en el que debería estar. Se llama en cada vuelta del bucle."""
        if modo == self.modo:
            return
        self.modo = modo
        self._desde = time.ticks_ms()
        # Tanto al callar como al empeorar, el tope se rearma: una situación
        # nueva merece volver a sonar.
        self._agotado = False

    def actualizar(self):
        if self.modo == self.CALLADO or self._agotado:
            self.pin.value(0)
            return
        transcurrido = time.ticks_diff(time.ticks_ms(), self._desde)
        if transcurrido >= config.MS_ALARMA_MAXIMA:
            self._agotado = True
            self.pin.value(0)
            return
        if self.modo == self.ALARMA:
            # 400 ms sonando, 200 ms callado: se oye urgente y continuo
            self.pin.value(1 if transcurrido % 600 < 400 else 0)
        else:
            # AVISO: dos pitidos de 100 ms, y 3 s de silencio
            fase = transcurrido % 3000
            self.pin.value(1 if fase < 100 or 250 <= fase < 350 else 0)

    def callar(self):
        self.modo = self.CALLADO
        self._agotado = False
        self.pin.value(0)


def modo_alarma(abierta, sin_usuario, ms_abierta):
    """Qué tiene que sonar, según el estado de la puerta.

    Está fuera del bucle principal a propósito: es una regla, no cableado, y
    así se puede probar sin la placa y sin esperar dos minutos. Las pruebas
    están en test_firmware.py.

    El orden de las condiciones es el orden de gravedad:
      1. Puerta abierta sin turno  -> alguien está sacando sin permiso.
      2. Abierta pasado el corte   -> ya se cobró y sigue abierta.
      3. Abierta más de 30 s       -> probablemente un olvido.
    """
    if not abierta:
        return Zumbador.CALLADO
    if sin_usuario:
        return Zumbador.ALARMA
    if ms_abierta >= config.SEGUNDOS_CORTE * 1000:
        return Zumbador.ALARMA
    if ms_abierta >= config.SEGUNDOS_AVISO_PUERTA * 1000:
        return Zumbador.AVISO
    return Zumbador.CALLADO


class Cerradura:
    """Chapa solenoide por relé. Se suelta sola cuando el backend asigna el turno.

    El pulso es bloqueante y el pin se devuelve en un finally, así es imposible
    que la chapa quede energizada aunque algo falle en el resto del programa.
    """

    SUELTA = config.RELE_ACTIVO_EN
    TRABADA = not config.RELE_ACTIVO_EN

    def __init__(self):
        self.pin = Pin(config.PIN_CERRADURA, Pin.OPEN_DRAIN, value=self.TRABADA)
        self.pulsos = 0
        self._ultimo = 0

    def abrir(self):
        """Un pulso: retrae el pestillo y lo devuelve."""
        try:
            self.pin.value(self.SUELTA)
            time.sleep_ms(config.MS_PULSO_CERRADURA)
        finally:
            self.pin.value(self.TRABADA)
        self.pulsos += 1
        self._ultimo = time.ticks_ms()

    def reintentar(self):
        """La puerta sigue cerrada: otro pulso, si quedan reintentos y ya descansó."""
        return (self.pulsos <= config.REINTENTOS_CERRADURA
                and time.ticks_diff(time.ticks_ms(), self._ultimo) >= config.MS_ESPERA_PULSO)

    def reposo(self):
        self.pin.value(self.TRABADA)
        self.pulsos = 0
