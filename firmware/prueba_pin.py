# Prueba suelta del pin del relé: lo cambia cada segundo y avisa por consola.
# Sirve para oír si el relé obedece al GPIO. Se corta con el botón Stop.
import time
from machine import Pin
import config

p = Pin(config.PIN_CERRADURA, Pin.OPEN_DRAIN, value=1)
print("Cambiando el GPIO", config.PIN_CERRADURA, "cada segundo. Escucha el relé.")

while True:
    p.value(1)
    print("  pin en 1")
    time.sleep(1)
    p.value(0)
    print("  pin en 0")
    time.sleep(1)
