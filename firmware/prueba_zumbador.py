# Prueba del zumbador: ejecútalo desde Thonny (F5).
#
# Verifica el cableado y los dos patrones de sonido, uno por uno, para que
# puedas distinguirlos de oído antes de montarlo en la maqueta.
#
# Conexión del módulo zumbador ACTIVO de 3 pines:
#   VCC (o +)      -> 3V3
#   GND (o -)      -> GND
#   I/O (o S, SIG) -> GPIO32
#
# Si no suena nada: revisa que el módulo diga 3,3 V o 3-5 V. Los de 5 V
# alimentados desde 3V3 suenan muy flojo o no suenan.
import time
import config
from sensores import Zumbador

z = Zumbador()
print("Pin %d en 0: tiene que estar en silencio." % config.PIN_ZUMBADOR)
time.sleep(2)

print("\n1) Prueba directa: un segundo sonando.")
z.pin.value(1)
time.sleep(1)
z.pin.value(0)
print("   Si no sonó, el problema es el cableado, no el programa.")
time.sleep(2)


def reproducir(modo, nombre, segundos):
    print("\n%s, durante %d s:" % (nombre, segundos))
    z.callar()
    z.pedir(modo)
    hasta = time.ticks_add(time.ticks_ms(), segundos * 1000)
    while time.ticks_diff(hasta, time.ticks_ms()) > 0:
        z.actualizar()
        time.sleep_ms(10)
    z.callar()


# Dos pitidos cortos cada 3 s: la puerta quedó abierta (casi siempre, olvido)
reproducir(Zumbador.AVISO, "2) AVISO: dos pitidos cortos y silencio", 9)
print("   Tendrías que haber contado 6 pitidos: 2 por cada ciclo de 3 s.")
time.sleep(2)

# Sonido sostenido: apertura sin turno, o puerta abierta pasado el corte
reproducir(Zumbador.ALARMA, "3) ALARMA: sostenido, 400 ms sí y 200 ms no", 6)
print("   Este tiene que sonar claramente más urgente que el anterior.")
time.sleep(2)

print("\n4) Tope por fatiga de alarma.")
print("   La alarma se corta sola al minuto (MS_ALARMA_MAXIMA = %d ms)," % config.MS_ALARMA_MAXIMA)
print("   para que nadie la termine tapando con cinta. No se prueba acá")
print("   porque habría que esperar un minuto: está cubierto en")
print("   test_firmware.py, que corre en la PC.")

z.callar()
print("\nFin de la prueba. El zumbador queda en silencio.")
