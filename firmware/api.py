# Cliente HTTP del backend Express
import gc
import json
import config

try:
    import requests
except ImportError:
    import urequests as requests

_HEADERS = {"Content-Type": "application/json", "x-device-key": config.DEVICE_KEY}

fallas_seguidas = 0  # main.py lo usa para reconectar el WiFi o reiniciar


def enviar(ruta, datos):
    """POST <API_URL>/<ruta>. Devuelve el JSON de respuesta o None si falló."""
    global fallas_seguidas
    gc.collect()  # HTTPS necesita memoria contigua; evita fallas tras muchas peticiones
    r = None
    try:
        try:
            r = requests.post(config.API_URL + "/" + ruta, data=json.dumps(datos),
                              headers=_HEADERS, timeout=config.HTTP_TIMEOUT_S)
        except TypeError:  # urequests antiguo sin timeout
            r = requests.post(config.API_URL + "/" + ruta, data=json.dumps(datos), headers=_HEADERS)
        if r.status_code != 200:
            print("HTTP", r.status_code, ruta, r.text[:120])
            fallas_seguidas += 1
            return None
        fallas_seguidas = 0
        return r.json()
    except Exception as e:
        fallas_seguidas += 1
        print("Error de red en", ruta, ":", e)
        return None
    finally:
        if r is not None:
            r.close()
