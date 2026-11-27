# Se ejecuta al encender, antes de main.py.
# Lo primero es dejar la cerradura trabada: hasta que el pin se define como
# salida queda flotando, y un relé activo en bajo podría soltarla solo.
from machine import Pin
import config
import wifi

Pin(config.PIN_CERRADURA, Pin.OPEN_DRAIN, value=not config.RELE_ACTIVO_EN)

# Si no logra conectar, main.py arranca igual y reintenta cada 10 s.
wifi.conectar()
