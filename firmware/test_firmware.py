# =====================================================================
# Pruebas del firmware que corren en la PC, sin la placa
#
# Ejecutar:  py firmware/test_firmware.py
#
# CÓMO SE PRUEBA SIN ESP32
# Los módulos que solo existen en MicroPython (machine, dht, hx711) se
# reemplazan por imitaciones, y el reloj de time.ticks_ms() por uno que avanza
# cuando la prueba lo dice. Gracias a eso se pueden probar 60 segundos de
# alarma en un instante, y verificar el patrón del zumbador leyendo el valor
# del pin en lugar de escucharlo.
#
# Lo que esto NO prueba: que el zumbador esté bien conectado. Eso se verifica
# en la placa con prueba_zumbador.py.
# =====================================================================
import sys
import time
import types
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

# --- Reloj controlado por la prueba -----------------------------------
reloj = {'ms': 0}
time.ticks_ms = lambda: reloj['ms']
time.ticks_diff = lambda a, b: a - b
time.ticks_add = lambda a, b: a + b
time.sleep_ms = lambda ms: None


def avanzar(ms):
    reloj['ms'] += ms


# --- Imitaciones de los módulos del ESP32 -----------------------------
class PinFalso:
    IN = 1
    OUT = 3
    OPEN_DRAIN = 7
    PULL_UP = 2

    def __init__(self, n, modo=None, value=0, **kw):
        self.n = n
        self.modo = modo
        self._v = int(bool(value))
        self.historia = [self._v]

    def value(self, v=None):
        if v is None:
            return self._v
        self._v = int(bool(v))
        self.historia.append(self._v)
        return None


maquina = types.ModuleType('machine')
maquina.Pin = PinFalso
maquina.WDT = lambda **kw: types.SimpleNamespace(feed=lambda: None)
sys.modules['machine'] = maquina

dht_falso = types.ModuleType('dht')
dht_falso.DHT22 = lambda pin: types.SimpleNamespace(
    measure=lambda: None, temperature=lambda: 5.0, humidity=lambda: 55.0,
)
sys.modules['dht'] = dht_falso


class HX711Falso:
    """Balanza falsa. La prueba le carga una cola de valores en gramos."""

    def __init__(self, dt, sck):
        self.offset = 0
        self.escala = 1
        self.cola = []
        self.fuente = None

    def gramos(self, n=5):
        avanzar(60)        # una lectura real tarda unas decenas de ms
        if self.cola:
            return self.cola.pop(0)
        return self.fuente() if self.fuente else 0.0


hx = types.ModuleType('hx711')
hx.HX711 = HX711Falso
sys.modules['hx711'] = hx

import config        # noqa: E402  (después de instalar las imitaciones)
import sensores      # noqa: E402


# =====================================================================
class PruebaZumbador(unittest.TestCase):

    def setUp(self):
        reloj['ms'] = 0
        self.z = sensores.Zumbador()

    def suena_en(self, ms):
        """Valor del pin en un instante dado desde que empezó el episodio."""
        reloj['ms'] = ms
        self.z.actualizar()
        return self.z.pin.value()

    def test_callado_al_arrancar(self):
        self.z.actualizar()
        self.assertEqual(self.z.pin.value(), 0, 'al encender no debe sonar nada')

    def test_alarma_es_sostenida(self):
        # 400 ms sonando y 200 ms callado, repetido
        self.z.pedir(sensores.Zumbador.ALARMA)
        self.assertEqual(self.suena_en(0), 1)
        self.assertEqual(self.suena_en(399), 1)
        self.assertEqual(self.suena_en(400), 0)
        self.assertEqual(self.suena_en(599), 0)
        self.assertEqual(self.suena_en(600), 1, 'el patrón debe repetirse cada 600 ms')

    def test_aviso_son_dos_pitidos_cortos(self):
        self.z.pedir(sensores.Zumbador.AVISO)
        self.assertEqual(self.suena_en(0), 1)      # primer pitido
        self.assertEqual(self.suena_en(99), 1)
        self.assertEqual(self.suena_en(100), 0)
        self.assertEqual(self.suena_en(250), 1)    # segundo pitido
        self.assertEqual(self.suena_en(349), 1)
        self.assertEqual(self.suena_en(350), 0)
        self.assertEqual(self.suena_en(1500), 0, 'entre ciclos tiene que haber silencio')
        self.assertEqual(self.suena_en(3000), 1, 'y repetir a los 3 s')

    def test_aviso_y_alarma_no_suenan_igual(self):
        # Que un olvido y un robo se distingan de oído no es un detalle:
        # si suenan igual, el personal no sabe si tiene que correr.
        self.z.pedir(sensores.Zumbador.AVISO)
        aviso = [self.suena_en(t) for t in range(0, 1200, 50)]
        self.z.pedir(sensores.Zumbador.ALARMA)
        reloj['ms'] = 0
        self.z._desde = 0
        alarma = [self.suena_en(t) for t in range(0, 1200, 50)]
        self.assertNotEqual(aviso, alarma)
        self.assertLess(sum(aviso), sum(alarma), 'la alarma debe sonar más que el aviso')

    def test_se_corta_al_minuto_por_fatiga_de_alarma(self):
        self.z.pedir(sensores.Zumbador.ALARMA)
        self.assertEqual(self.suena_en(59_000), 1, 'antes del tope sigue sonando')
        self.assertEqual(self.suena_en(config.MS_ALARMA_MAXIMA), 0, 'al tope se calla')
        # Y sigue callado aunque se siga pidiendo la alarma
        self.z.pedir(sensores.Zumbador.ALARMA)
        self.assertEqual(self.suena_en(70_000), 0)
        self.assertEqual(self.suena_en(120_000), 0)

    def test_se_rearma_cuando_la_causa_desaparece(self):
        self.z.pedir(sensores.Zumbador.ALARMA)
        self.suena_en(config.MS_ALARMA_MAXIMA)      # se agota
        self.assertEqual(self.z.pin.value(), 0)

        self.z.pedir(sensores.Zumbador.CALLADO)     # se cerró la puerta
        self.z.pedir(sensores.Zumbador.ALARMA)      # y la vuelven a abrir
        self.z.actualizar()
        self.assertEqual(self.z.pin.value(), 1, 'un episodio nuevo debe volver a sonar')

    def test_al_empeorar_vuelve_a_sonar(self):
        # Estaba en aviso, se agotó el tope, y la cosa se agrava: tiene que
        # sonar otra vez. Si no, el caso grave quedaría silenciado por el leve.
        self.z.pedir(sensores.Zumbador.AVISO)
        self.suena_en(config.MS_ALARMA_MAXIMA)
        self.assertEqual(self.z.pin.value(), 0)
        self.z.pedir(sensores.Zumbador.ALARMA)
        self.z.actualizar()
        self.assertEqual(self.z.pin.value(), 1)

    def test_callar_apaga_el_pin(self):
        self.z.pedir(sensores.Zumbador.ALARMA)
        self.suena_en(0)
        self.assertEqual(self.z.pin.value(), 1)
        self.z.callar()
        self.assertEqual(self.z.pin.value(), 0)


# =====================================================================
class PruebaDecisionDeAlarma(unittest.TestCase):
    """Cuándo suena cada cosa. Es la regla del negocio de la alarma."""

    CALLADO = sensores.Zumbador.CALLADO
    AVISO = sensores.Zumbador.AVISO
    ALARMA = sensores.Zumbador.ALARMA

    def modo(self, abierta, sin_usuario, segundos):
        return sensores.modo_alarma(abierta, sin_usuario, segundos * 1000)

    def test_puerta_cerrada_nunca_suena(self):
        self.assertEqual(self.modo(False, False, 0), self.CALLADO)
        self.assertEqual(self.modo(False, False, 9999), self.CALLADO)
        # Ni siquiera si quedó marcado "sin usuario": con la puerta cerrada
        # no hay nada que denunciar.
        self.assertEqual(self.modo(False, True, 9999), self.CALLADO)

    def test_apertura_sin_permiso_suena_de_inmediato(self):
        # No espera 30 s: si abrieron sin turno, el aviso tiene que ser ya
        self.assertEqual(self.modo(True, True, 0), self.ALARMA)
        self.assertEqual(self.modo(True, True, 1), self.ALARMA)
        self.assertEqual(self.modo(True, True, 300), self.ALARMA)

    def test_con_turno_hay_margen_para_servirse(self):
        # Quien tiene turno no debe recibir una alarma por usar la heladera
        for s in (0, 5, 15, 29):
            self.assertEqual(self.modo(True, False, s), self.CALLADO,
                             f'a los {s} s con turno no debe sonar nada')

    def test_a_los_30_segundos_avisa_del_olvido(self):
        self.assertEqual(self.modo(True, False, 30), self.AVISO)
        self.assertEqual(self.modo(True, False, 60), self.AVISO)
        self.assertEqual(self.modo(True, False, 119), self.AVISO)

    def test_pasado_el_corte_escala_a_alarma(self):
        # A los 2 min ya se cobró y la puerta sigue abierta: el frío se va
        self.assertEqual(self.modo(True, False, config.SEGUNDOS_CORTE), self.ALARMA)
        self.assertEqual(self.modo(True, False, 600), self.ALARMA)

    def test_los_umbrales_salen_de_config(self):
        # Si alguien cambia los tiempos en config.py, la regla los sigue
        self.assertLess(config.SEGUNDOS_AVISO_PUERTA, config.SEGUNDOS_CORTE)
        self.assertEqual(self.modo(True, False, config.SEGUNDOS_AVISO_PUERTA), self.AVISO)
        self.assertEqual(self.modo(True, False, config.SEGUNDOS_AVISO_PUERTA - 1), self.CALLADO)


# =====================================================================
class PruebaBalanza(unittest.TestCase):

    def setUp(self):
        reloj['ms'] = 0
        self.b = sensores.Balanza()

    def test_devuelve_gramos_y_no_solo_el_conteo(self):
        self.b.hx.cola = [1810.2]
        self.assertAlmostEqual(self.b.gramos(), 1810.2, places=2)

    def test_conteo_de_respaldo_usa_el_peso_quemado(self):
        # Respaldo: el conteo que vale lo calcula el backend con el producto
        # configurado. Esto solo cubre el caso de que no haya producto activo.
        self.assertEqual(self.b.contar(362.03836 * 5), 5)
        self.assertEqual(self.b.contar(0), 0)
        self.assertEqual(self.b.contar(-50), 0, 'un peso negativo no son unidades negativas')

    def test_medida_estable_descarta_los_extremos(self):
        # Tres lecturas dentro del margen: devuelve la del medio
        self.b.hx.cola = [1808.0, 1812.0, 1810.0]
        gramos, unidades = self.b.medida_estable()
        self.assertEqual(gramos, 1810.0, 'debe quedarse con la del medio, no la última')
        self.assertEqual(unidades, 5)

    def test_medida_estable_espera_a_que_se_asiente(self):
        # Primero el peso se mueve (una mano dentro), después se queda quieto.
        # No debe aceptar ninguna de las lecturas movidas.
        self.b.hx.cola = [500.0, 2500.0, 900.0, 1810.0, 1809.0, 1811.0]
        gramos, _ = self.b.medida_estable()
        self.assertEqual(gramos, 1810.0)

    def test_medida_estable_respeta_el_tope_de_tiempo(self):
        # Si nunca se asienta, no se queda colgada: devuelve lo que tiene
        alterna = {'n': 0}

        def inestable():
            alterna['n'] += 1
            return 0.0 if alterna['n'] % 2 else 5000.0

        self.b.hx.fuente = inestable
        inicio = reloj['ms']
        gramos, unidades = self.b.medida_estable()
        transcurrido = reloj['ms'] - inicio
        self.assertGreaterEqual(transcurrido, config.TIMEOUT_ESTABILIZAR_MS)
        self.assertIsInstance(gramos, float)
        self.assertIsInstance(unidades, int)

    def test_botellas_estables_sigue_sirviendo_para_el_respaldo_http(self):
        self.b.hx.cola = [1810.0, 1809.0, 1811.0]
        self.assertEqual(self.b.botellas_estables(), 5)


# =====================================================================
class PruebaCerradura(unittest.TestCase):

    def test_el_pin_vuelve_a_trabado_siempre(self):
        reloj['ms'] = 0
        c = sensores.Cerradura()
        self.assertEqual(c.pin.value(), 1, 'en reposo el relé no conduce: puerta trabada')
        c.abrir()
        self.assertEqual(c.pin.value(), 1, 'después del pulso debe quedar trabada otra vez')
        # Durante el pulso pasó por 0 (relé conduciendo)
        self.assertIn(0, c.pin.historia)


if __name__ == '__main__':
    unittest.main(verbosity=2)
