# Taypi Refri

Control de bebidas por peso con IoT para **Taypi Uta**, restaurante turístico en Tiwanaku.

El refrigerador de bebidas está abierto a los visitantes y no hay personal dedicado a atenderlo: lo que se saca no queda registrado y la cuenta del día se arma de memoria. Taypi Refri cierra ese hueco. El refrigerador queda trabado, se destraba solo para quien tiene turno, y una balanza cuenta cuántas unidades se llevó cada persona.

```
                         ┌─ zumbador: alarma local
ESP32 (MicroPython) ─────┤                              ┌─ web React (Vercel)
  HX711 + celda de carga │   WebSocket (wss)            │    /        cuenta del día
  MC-31, DHT22, LEDs     └──────────────► API Express ──┤    /abrir   QR del refrigerador
  relé + cerradura 12 V                    (Render)     │    /admin   panel y cuentas
                                               │        └─ 
                                               ▼
                                   PostgreSQL (Supabase)
```

**El nodo mide, el servidor interpreta.** El ESP32 envía **gramos**; cuántas unidades son lo calcula el backend con el peso del producto configurado en la base de datos. Por eso cambiar de bebida es una pantalla en la web y no una reprogramación de la placa.

## Aporte ingenieril

### 1. El producto dejó de estar quemado en el firmware

Antes, el peso de una unidad era una constante en `firmware/config.py`: el sistema solo servía para una bebida, y cambiarla exigía reprogramar el ESP32 con Thonny. Ahora vive en la tabla `productos` y se configura desde **Equipo → Producto en la balanza**.

La separación es deliberada:

| Qué | Dónde vive | Por qué |
|---|---|---|
| `ESCALA` | en el ESP32 | es la pendiente de la celda y no se corre sola |
| `OFFSET`, el cero | en el ESP32, pero se rehace desde la web | la celda deriva, y hay que poder corregirla sin Thonny |
| Peso unitario del producto | en la base de datos | es regla de negocio y cambia |

El cero merece su propia explicación. Una celda de carga se desvía con el tiempo y con la temperatura: con el estante vacío puede marcar 80 g hoy y 100 g dentro de un rato, y ese sobrante se suma a todas las lecturas hasta mover los conteos. Corregirlo era abrir Thonny y editar `config.py`. Ahora está el botón **Equipo → El cero de la balanza → Hacer tara**: viaja por el mismo WebSocket que ya le avisa del turno al nodo, el nodo guarda el cero nuevo en `calibracion.json` para que sobreviva a un reinicio, y responde cuánto marcaba antes.

Eso cierra un bucle que estaba abierto a la mitad: el autodiagnóstico ya avisaba de la deriva —`peso_fuera_de_multiplo` nombra «el cero se corrió» como una de sus tres causas posibles—, pero la cura vivía en otro programa. Ahora el aviso y el botón están en la misma pantalla.

Además se guarda la **medición** (`lecturas.gramos`) y no solo su interpretación. Con los gramos se puede recalcular el conteo si cambia el producto; con el conteo guardado bajo un peso equivocado, el dato se perdió para siempre. Y una deriva de la balanza solo se ve en los gramos: el redondeo al entero la esconde.

La pantalla incluye un ayudante que calcula el peso unitario desde la propia balanza: se ponen N unidades, se dice cuántas son, y el sistema divide. Evita el error de tipeo, que acá se paga con cobros equivocados.

### 2. Capa de autodiagnóstico

El peor modo de falla de este sistema no es el robo: es que **la balanza se desvíe de a poco y nadie se entere**. El sistema seguiría contando y cobrando con total confianza, y todos los cobros serían equivocados. Un sistema de cobro que puede fallar en silencio es el problema serio.

`backend/src/anomalias.js` vigila cada lectura y abre una anomalía cuando algo se sale de lo normal:

| Anomalía | Qué significa |
|---|---|
| `peso_fuera_de_multiplo` | el peso no es un múltiplo del producto: otra bebida, una unidad mal apoyada, o el cero corrido |
| `peso_inestable` | con la puerta cerrada el peso se mueve más que el ruido: la celda roza algo |
| `sensor_pegado` | la balanza repite el mismo valor exacto durante minutos: el HX711 dejó de responder |
| `clima_pegado` | el DHT22 no varía: está colgado |
| `temperatura_subiendo` | sube con la puerta cerrada: burlete o compresor |
| `apertura_sin_turno` | abrieron sin permiso |

**Qué tipo de aprendizaje es.** No supervisado. No existe un conjunto de lecturas etiquetadas como anómalas, y fabricarlo sería inventar el resultado. Lo que sí hay es mucho dato de funcionamiento normal: se modela esa distribución y se marca lo que se sale.

**Ningún umbral está elegido a mano.** `backend/src/aprendizaje.js` los deduce del histórico real:

- La sigma del ruido se estima sobre las **diferencias entre lecturas consecutivas**, no sobre los valores. Si se usaran los valores, una deriva lenta inflaría la sigma y el detector se volvería ciego justo ante la falla que tiene que encontrar.
- Se usa la **MAD** (desviación absoluta mediana) en vez de la desviación típica: un solo golpe en la mesa arruina una desviación típica, pero no mueve una mediana.
- Los umbrales se fijan en un **percentil alto de lo observado sano**, de modo que ninguna ventana normal del histórico dispare una falsa alarma.

Es detección estadística de anomalías (control estadístico de proceso), no una red neuronal. La ventaja es que cada umbral se puede rastrear hasta el dato que lo produjo.

```bash
cd backend
npm run entrenar                  # informe, sin guardar nada
npm run entrenar -- --escribir    # guarda en anomalias_modelo
```

Mientras no se haya entrenado, el detector usa valores por defecto conservadores.

**Sin histórico todavía.** Un refrigerador recién instalado no tiene de dónde aprender. Para poder mostrarlo funcionando antes de juntar días de datos:

```bash
npm run simular-historial              # 6 h de lecturas + entrenamiento
npm run simular-historial -- --deshacer
```

Lo que se simula es la **telemetría**, no los resultados: los umbrales los calcula el mismo código, con la misma estadística. Las lecturas quedan marcadas con `lecturas.simulado`, y mientras haya alguna, la pantalla de autodiagnóstico lo dice en grande: un umbral que parece medido y no lo es engaña más que no tenerlo.

El generador está en `backend/src/simulacion.js` y tiene su propia prueba: pasar ese histórico por el detector no abre **ninguna** anomalía. Si la generación metiera rarezas, el entrenamiento aprendería umbrales anchos y el detector quedaría ciego.

### 3. Alarma local con respuesta graduada

Hasta ahora una apertura sin permiso **se registraba y nadie en el salón se enteraba**. Un sistema que detecta un robo y no avisa a nadie no es seguridad, es un cuaderno de notas.

| Situación | Sonido |
|---|---|
| Puerta cerrada | nada |
| Abierta sin turno | alarma sostenida, al instante |
| Con turno, primeros 30 s | nada |
| Con turno, pasados 30 s | dos pitidos cortos cada 3 s |
| Pasados 2 min | alarma sostenida |

El aporte no es el pitido, es que la respuesta sea graduada y **acotada**: la alarma se corta sola al minuto. Un zumbador que suena sin parar lo terminan tapando con cinta, y entonces no protege nada. Eso tiene nombre, **fatiga de alarma**. Se rearma cuando la causa desaparece, y también si la situación empeora.

La regla está en `sensores.modo_alarma()`, una función pura y fuera del bucle principal, para poder probarla sin la placa.

## Estructura

| Carpeta | Contenido |
|---|---|
| `firmware/` | MicroPython: `main.py`, `sensores.py`, `config.py`, `hx711.py`, `ws.py`, pruebas en placa (`prueba_*.py`) y en PC (`test_firmware.py`) |
| `backend/` | API Express: autenticación, turnos, cuentas, productos y autodiagnóstico. Pruebas en `test/`, simuladores y servidor de demostración en `scripts/` |
| `sql/` | `esquema.sql` y las migraciones `migracion_*.sql`, que el backend aplica solo al arrancar |
| `web/` | React + Vite |
| `docs/` | Circuito, base de datos, flujo, API e informe |

## Cómo funciona

1. Te logueas con Google y tocas **Abrir refrigerador**, o escaneás el QR pegado en la puerta. Solo se puede si nadie lo está usando.
2. El backend busca tu cuenta de hoy (si no existe, la crea) y te da el turno. El LED verde se enciende y tenés **20 s** para abrir.
3. **Al abrir**, el ESP32 envía el peso. **Al cerrar**, lo envía otra vez. La diferencia, convertida a unidades, se suma a tu cuenta.
4. Si la puerta sigue abierta a los **2 min**, se envía un corte y se cobra lo sacado hasta ese momento. El refrigerador sigue siendo tuyo hasta que cierres, y lo que falte se cobra al cerrar.
5. El admin ve las cuentas impagas y las marca como pagadas.

| Caso | Qué pasa |
|---|---|
| Un cliente devuelve botellas | Se resta de su cuenta, sin bajar de 0 |
| El admin abre y hay más botellas | Es una reposición, no afecta ninguna cuenta |
| Se abre la puerta sin turno | Se registra sin usuario, el LED rojo parpadea y suena la alarma |
| Falla el envío de un evento | El ESP32 reintenta; si llega repetido, el backend lo ignora |
| Se corta la luz o se cuelga el programa | La cerradura queda **trabada**: el contacto del relé es normalmente abierto |

| LED | Significado |
|---|---|
| Verde fijo | Es tu turno: abrí la puerta |
| Rojo fijo | Libre o en uso por otra persona |
| Rojo parpadeando | Puerta abierta sin turno |
| Verde y rojo parpadeando | Sin conexión |
| Verde parpadea un momento | Retiro registrado |

## Conexiones

| Componente | ESP32 |
|---|---|
| HX711 DT / SCK | GPIO16 / GPIO4 |
| MC-31 (sensor de puerta) | GPIO27 con `PULL_UP`, y GND |
| DHT22 datos | GPIO15 |
| LED verde / rojo | GPIO25 / GPIO26 (220 Ω a GND) |
| Relé de la cerradura | GPIO33 en colector abierto, módulo JQC3F alimentado desde **3V3** |
| Zumbador activo | GPIO32, por transistor NPN con 1 kΩ en la base |

El relé se alimenta desde 3V3 y no desde 5 V: a 5 V el optoacoplador no apaga del todo y el relé se queda pegado. El síntoma es su diodo verde brillando débil en vez de apagarse.

El zumbador consume más de lo que conviene pedirle a un pin, así que va por transistor: GPIO32 → 1 kΩ → base, emisor a GND, colector a la pata negativa del zumbador, y la positiva a 3V3. Son 2,6 mA de base para unos 25 mA de carga: beta forzada de 10, saturación garantizada.

### Alimentación

La maqueta se alimenta sola, con **dos fuentes separadas**:

| Qué alimenta | Fuente |
|---|---|
| Cerradura solenoide | Adaptador de **12 V** a la pared |
| ESP32 y todos los sensores | Cargador de celular por **USB (5 V)** |

**Son dos circuitos independientes a propósito.** No comparten ni positivo ni masa: lo único que los une es el relé, y lo hace **mecánicamente**, no eléctricamente. El solenoide es una bobina, y al cortarle la corriente devuelve un pico de tensión inverso; si compartiera masa con la placa, ese pico se le metería al ESP32. Separarlos es más barato y más seguro que filtrarlo.

El ESP32 no podría alimentar la cerradura aunque se quisiera: el solenoide pide del orden de un amperio, y un pin da 40 mA.

Detalle completo en [docs/circuito.md](docs/circuito.md).

## Pruebas

```bash
cd backend && npm test        # 29 pruebas: API real contra PostgreSQL en memoria (PGlite)
py firmware/test_firmware.py  # 21 pruebas: zumbador, balanza y cerradura, sin placa
```

Las del firmware reemplazan `machine`, `dht` y `hx711` por imitaciones y el reloj de `time.ticks_ms()` por uno que avanza cuando la prueba lo dice: así se prueban 60 segundos de alarma en un instante y se verifica el patrón del zumbador leyendo el pin en vez de escucharlo.

En la placa, además:

```
prueba_sensores.py    balanza, puerta y clima
prueba_cerradura.py   el relé y el solenoide
prueba_zumbador.py    el cableado y los dos patrones de sonido
```

## Servidor de demostración

Muestra el sistema completo **sin Supabase, sin Render y sin el ESP32**: la misma API y el mismo esquema, con la base dentro del proceso y datos sembrados. Si en la exposición se cae internet o el plan gratuito de Render está dormido, esto sigue andando.

```bash
cd backend && npm run demo
```

Siembra 30 minutos de lecturas, entrena el detector con ellas, e imprime un token de administrador listo para pegar en el navegador. Para simular el nodo, en otra terminal:

```bash
cd backend && npm run simular-ws
```

Comandos: `a` abre la puerta · `c <n>` cierra con n unidades · `k <n>` corte · `d <g>` corre el cero de la balanza · `p` simula el sensor pegado · `t <n>` la temperatura sube n °C/min · `q` sale.

`d`, `p` y `t` sirven para mostrar el autodiagnóstico en vivo:

| Comando | Qué abre | Cuánto tarda |
|---|---|---|
| `d 300` | `peso_fuera_de_multiplo` | ~20 s |
| `p` | `sensor_pegado` | ~1 min |
| `a` (sin turno) | `apertura_sin_turno` | al instante |
| `t 2` | `temperatura_subiendo` | ~5 min |

La temperatura tarda **a propósito**: la ventana de la pendiente dura 10 min y se exige que esté cubierta a la mitad antes de calcular nada. Declarar "se está perdiendo el frío" con dos minutos de datos sería adivinar. Si hay que mostrarlo en una presentación, se lanza `t 2` al principio y se vuelve a la pantalla al final.

## Puesta en marcha

### 1. Base de datos (Supabase)
1. Crear un proyecto en [supabase.com](https://supabase.com).
2. En **SQL Editor**, ejecutar `sql/esquema.sql`.
3. En **Connect → Session pooler**, copiar la cadena de conexión: es la `DATABASE_URL`.

**Las migraciones no se ejecutan a mano.** El backend aplica solo, al arrancar, las de `sql/migracion_*.sql` (`backend/src/migraciones.js`). Antes eran dos pasos separados —desplegar y migrar— que había que acordarse de hacer en orden, y si el backend subía primero, el código nuevo corría contra el esquema viejo.

Se puede hacer así porque son **aditivas e idempotentes**: solo `add column if not exists` y `create ... if not exists`, nada que borre o renombre. Volver a ejecutarlas no cambia nada, y eso está probado en `test/migraciones.test.js`. Una migración destructiva no debería correr sola nunca.

Si la migración falla, el servidor arranca igual y lo dice: las lecturas se guardan sin gramos y el conteo lo sigue haciendo el nodo con su peso de respaldo. Un despliegue no deja el refrigerador inservible por una migración pendiente.

Para aplicarlas desde la PC, sin levantar el servidor:

```bash
cd backend && npm run migrar
DATABASE_URL="postgresql://…" npm run migrar    # contra otra base
```

### 2. Google
1. En [Google Cloud Console](https://console.cloud.google.com), **APIs y servicios → Credenciales**, crear un **ID de cliente OAuth** de tipo *Aplicación web*.
2. En **Orígenes de JavaScript autorizados**, agregar `http://localhost:5173` y la URL de Vercel.
3. Copiar el **Client ID**.

### 3. Backend
```bash
cd backend
cp .env.example .env
npm install
npm test
npm run dev
```
Completar `.env` con `DATABASE_URL`, `GOOGLE_CLIENT_ID`, un `JWT_SECRET` y una `DEVICE_KEY` inventados, y `WEB_ORIGIN` con la URL de la web.

Para publicarlo en **Render**: *Web Service*, *Root Directory* `backend`, *Build* `npm install`, *Start* `npm start`, con las mismas variables. En el plan gratis el servicio se duerme tras 15 min sin tráfico, pero el ESP32 le envía datos cada segundo y lo mantiene despierto.

### 4. Web
```bash
cd web
cp .env.example .env
npm install
npm run dev
```
Completar `.env` con `VITE_API_URL` y `VITE_GOOGLE_CLIENT_ID`. En **Vercel**, *Root Directory* `web` y las mismas variables.

### 5. Primer administrador
Entrar una vez a la web con Google y después ejecutar en Supabase:
```sql
update usuarios set rol = 'admin' where email = 'tu-correo@gmail.com';
```

### 6. ESP32
1. Editar `firmware/config.py` con el WiFi, la `WS_URL` (`wss://<tu-api>.onrender.com/ws/dispositivo`) y la `DEVICE_KEY`.
2. Subir todos los archivos de `firmware/` con Thonny.
3. Ejecutar `prueba_sensores.py` y ajustar `PUERTA_CERRADA_VALOR` al valor que muestre `pin` con la puerta cerrada.
4. Ejecutar `prueba_cerradura.py` y `prueba_zumbador.py`.
5. Reiniciar la placa.

Si el WebSocket diera problemas, se sube `main_http.py` como `main.py` y el nodo vuelve a enviar por HTTP, sin tocar el backend.

### 7. Configurar el producto
En la web, **Equipo → Producto en la balanza**: agregar la bebida, activarla, y usar el ayudante para calcular su peso desde la balanza.

### 8. Entrenar el detector
Dejar el nodo funcionando un rato (cuanto más, mejor) y después:
```bash
cd backend && npm run entrenar -- --escribir
```
Si todavía no hay histórico y hace falta mostrarlo funcionando, `npm run simular-historial` carga uno simulado y entrena con él; queda marcado como simulado y se borra con `--deshacer`.

### 9. QR
- **QR de las mesas:** la URL de la web.
- **QR del refrigerador:** `<url-de-la-web>/abrir`.

## Decisiones de diseño

**El estante identifica el producto, no la balanza.** Una celda de carga mide masa, no sabe qué la produjo. Con una cerveza de 1 L y una gaseosa de 300 ml en el mismo piso, una caída de peso es ambigua, y un cobro ambiguo es un cobro equivocado. La solución no fue un sensor mejor: fue **dedicar cada piso a un solo producto**. Así un problema sin solución confiable se convierte en contar unidades de masa conocida.

**Tres filtros antes de dar un conteo por bueno.** Promedio sin extremos (un golpe en la mesa no cuenta), tres medidas seguidas dentro de un margen en gramos (una mano moviéndose adentro no cuenta), y redondeo al entero (media botella no existe).

**La cerradura falla en el estado seguro.** El contacto del relé es normalmente abierto: sin corriente, trabada.

**Un solo turno a la vez lo garantiza la base de datos**, con un índice único parcial, no el código. Lo mismo para un solo producto activo. El código se puede equivocar; la restricción rechaza el dato igual.

**El entrenamiento tiene que mirar lo mismo que el detector.** Las ventanas de peso se toman sobre tramos **continuos** con la puerta cerrada. Entre dos lecturas cerradas puede haber pasado una apertura entera, y entonces el salto no es ruido sino la botella que alguien sacó: una sola ventana a caballo de una apertura metía 360 g en la distribución y el umbral aprendido pasaba de 5 g a 440 g, o sea el detector quedaba ciego. El detector en vivo ya descartaba sus ventanas al abrirse la puerta; el que no lo hacía era el entrenamiento. Se encontró ejecutándolo sobre el histórico simulado, no leyéndolo.

**WebSocket y no HTTP ni MQTT.** HTTP abría un handshake TLS en cada envío. MQTT exigía un broker y no hacía falta. Con una sola conexión abierta, el backend avisa del turno sin esperar la próxima lectura: **61 ms medidos**.

**Supabase solo como base de datos.** RLS activado sin políticas cierra su API automática. No se usa Supabase Auth ni su REST.

**No se modela lo que no se puede medir.** No hay tabla de pisos: la maqueta tiene una sola celda de carga, así que una tabla de pisos sería decorativa. Cuando haya una celda por piso, se agrega una columna `piso` a `productos` y una por lectura.

## Próxima entrega
- Asociar cada usuario a una reserva antes de poder usar el refrigerador.
- Limpiar las lecturas antiguas: una por segundo son unas 86 400 por día.
- Avisar al personal fuera del salón: hoy la alarma es local.
