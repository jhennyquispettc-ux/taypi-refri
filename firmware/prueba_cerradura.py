# Prueba del relé y la chapa: ejecútalo desde Thonny (F5).
# Da tres pulsos con pausas, igual que hace main.py al asignarse un turno.
#
# Primera vez: con el adaptador de 12 V DESENCHUFADO, solo para oír el relé.
# Si los clics suenan al revés (suena al arrancar y se calla en el pulso),
# cambia RELE_ACTIVO_EN en config.py y vuelve a correr esto.
import time
import config
from sensores import Cerradura

cerradura = Cerradura()
print("Chapa trabada. Pin %d en %d" % (config.PIN_CERRADURA, cerradura.TRABADA))
print("No debería haber sonado ningún clic todavía.")
time.sleep(3)

for n in range(1, 4):
    print("Pulso %d: soltando %d ms" % (n, config.MS_PULSO_CERRADURA))
    cerradura.abrir()
    print("   trabada de nuevo")
    time.sleep_ms(config.MS_ESPERA_PULSO)

cerradura.reposo()
print("Fin de la prueba. La chapa queda trabada.")
