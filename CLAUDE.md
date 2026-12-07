# Taypi Refri v2: contexto para Claude Code

Producto mínimo de un proyecto académico de IoT. En el README están la puesta en marcha y el flujo.

## Decisiones acordadas (no cambiarlas sin preguntar; el usuario prefiere lo simple pero determinista)

**Arquitectura**
- El backend es propio, en **Node + Express** y publicado en Render.
- La base de datos es **PostgreSQL de Supabase**, usado solo como base de datos: RLS activado sin políticas para cerrar su API automática.
- La web es React + Vite y se publica en Vercel. No se usa la API REST de Supabase ni Supabase Auth.

**Usuarios**
- Todos entran **con Google**: Google Identity Services envía un ID token, el backend lo verifica y devuelve un JWT propio.
- `usuarios.rol` vale `cliente` o `admin`. El primer admin se asigna por SQL.
- No hay perfiles ni edición de datos.

**Turnos**
- Solo un usuario a la vez: lo garantiza el índice único parcial `turnos_un_activo`.
- Hay **20 s para abrir** desde que se asigna el turno, más 2 s de gracia en el servidor.
- Dos formas de pedir el turno: el botón de la web y el QR del refrigerador (`/abrir`).

**El nodo mide, el servidor interpreta** (migración 02)
- El ESP32 envía **gramos**; el conteo de unidades lo calcula el backend con el peso del producto activo de la tabla `productos`. El `botellas` que manda el nodo es solo respaldo, por si no hay producto activo.
- `ESCALA` se queda en la placa: es la pendiente de la celda, no se corre sola. `PESO_BOTELLA` quedó como respaldo.
- **El cero (`OFFSET`) sí se rehace desde la web.** La celda deriva —con el estante vacío puede marcar 80 g y al rato 100—, y ese sobrante se arrastra a todos los conteos. El botón «Hacer tara» de Equipo manda `{t:'tara'}` al nodo por el mismo WebSocket que ya le avisa del turno; el nodo mide, guarda el cero nuevo en `calibracion.json` (que manda sobre `config.py` y sobrevive a un reinicio) y responde `tara_ok` con cuánto marcaba antes. El backend espera esa respuesta: no dice que el cero se rehizo si nadie lo rehizo.
- La tara tiene dos cerrojos en el backend: no se manda **con un turno activo** (alguien podría tener la puerta abierta) ni **con más de 2000 g en la balanza** (eso no es deriva, es un estante lleno, y tarar ahí borra el stock).
- El detector y la cura quedaron a un clic: `peso_fuera_de_multiplo` nombra «el cero se corrió» como una de sus tres causas, y el botón que lo corrige está en la misma pantalla.
- Se guarda `lecturas.gramos` además del conteo: con los gramos se recalcula si cambia el producto, y una deriva de la balanza solo se ve ahí (el redondeo al entero la esconde).
- Un solo producto activo a la vez, garantizado por el índice `productos_un_activo`.
- Todo es aditivo y tolerante: si la migración 02 no se ejecutó, el sistema funciona como antes.

**Autodiagnóstico** (el aporte ingenieril)
- `src/anomalias.js` revisa cada lectura y abre anomalías en la tabla `anomalias`. El índice `anomalias_una_abierta_por_tipo` impide repetir la misma mientras siga abierta.
- `src/aprendizaje.js` deduce los umbrales del histórico real y los guarda en `anomalias_modelo` (`npm run entrenar -- --escribir`). Es **no supervisado**: se modela lo normal y se marca lo que se sale. No es una red neuronal, y eso se dice así.
- Sigma estimada sobre las **diferencias** entre lecturas consecutivas (una deriva lenta no debe inflarla) y con **MAD**, no desviación típica.
- Las pendientes exigen un intervalo real de al menos 60 s: sin eso la regresión divide por casi cero y abre alarmas falsas.
- Las ventanas de peso del entrenamiento se toman sobre **tramos continuos**: una ventana a caballo de una apertura mete una botella entera en la distribución y el umbral se va de 5 g a 440 g. El entrenamiento tiene que mirar lo mismo que el detector.
- `src/simulacion.js` genera un histórico sano para poder mostrar el detector sin datos reales. Va marcado en `lecturas.simulado` y la web lo avisa. Lo simulado es la telemetría, nunca los resultados.

**Migraciones**
- El backend aplica solo, al arrancar, las de `MIGRACIONES` en `src/migraciones.js`. Solo pueden ir ahí las **aditivas e idempotentes**; una destructiva no corre sola.
- Si falla, se avisa y el servidor arranca igual: el código tolera que falten.
- Las pruebas las cargan con `aplicarMigraciones()`, no leyendo los .sql a mano, para que no se desincronicen.

**Zumbador**
- Módulo activo en GPIO32, por transistor NPN con 1 kΩ en la base.
- La regla de cuándo suena está en `sensores.modo_alarma()`, función pura, probada en `firmware/test_firmware.py`.
- Respuesta graduada (aviso a los 30 s, alarma sin turno o pasado el corte) y **tope de 60 s por episodio**, contra la fatiga de alarma.

**Eventos del ESP32**
- El ESP32 envía `apertura` y `cierre` con los gramos, y el backend calcula la diferencia en unidades.
- Si la puerta sigue abierta a los **2 min**, envía un `corte` (se cobra) y el turno sigue bloqueado para el mismo usuario hasta el cierre real.
- Los eventos se reintentan hasta recibir 200. No hay ids únicos: un evento repetido se ignora porque el estado del turno ya cambió.

**Cuentas**
- Hay **una cuenta por usuario y por día** (hora de Bolivia), que guarda solo la cantidad de bebidas y si está pagada. No hay montos.
- Tener cuentas impagas no bloquea el uso.
- Una devolución de un cliente resta de su cuenta, sin bajar de 0. Si el turno es de un admin, el aumento es una reposición y no se crea cuenta. Una apertura sin turno queda registrada con `usuario_id` null.

**Lecturas y web**
- El ESP32 habla con el backend por una **única conexión WebSocket** (`/ws/dispositivo`, autenticada con `x-device-key`). Manda una **lectura cada 1 s** y **se guardan todas**.
- Se eligió WebSocket sobre HTTP porque `urequests` abría un handshake TLS en cada envío, y sobre MQTT porque no hace falta broker y los mensajes entrantes mantienen despierto el plan gratuito de Render.
- El backend **avisa al nodo** en cuanto se asigna un turno, sin esperar a su siguiente lectura. Medido: 61 ms. Eso es lo que dispara la cerradura.
- Las rutas HTTP `/api/dispositivo/*` se conservan como respaldo (`firmware/main_http.py`).
- La web consulta cada 2 s (polling) y además escucha `/ws/web`, un canal que **no lleva datos**: solo avisa "algo cambió" para que consulte en el acto. Los datos siguen yendo por `/api/estado`, que ya pide el token, así no hace falta mandar el JWT por el WebSocket. Si el canal se cae, el polling sigue solo.
- El aviso a la web se manda cuando llega un evento del nodo o cuando cambia el estado del turno, no en cada lectura.
- El admin tiene un dashboard (gráficas de botellas y de temperatura con humedad) y una pantalla separada de cuentas (impagas y pagadas).

**Interfaz**
- **La identidad es la de la presentación de la defensa**, no una paleta inventada para la web: mismos valores de color, mismas tipografías y mismos recursos. Si cambia una, cambian las dos.
- **Naranja y blanco, una sola familia.** El naranja quemado del logo (`--naranja: #B5491C`) llena la barra lateral; el resto del color son parientes suyos: terracota `#C0532B`, granate `#8E2F26`, ocre `#E9B33C`, adobe `#A5664A`, sobre arena `#F4E6CE` / arena clara `#FBF3E4` y tierra `#2E1A12`. El fucsia del aguayo se quitó: metía un séptimo tono y dejaba la página multicolor.
- **El celeste `#3C7FB8` es el único color frío y vive dentro de las gráficas.** Ahí sí hace falta: dos series cálidas se confunden al cruzarse, y una cálida con una fría se separan solas incluso impresas en blanco y negro. Fuera de las gráficas no aparece. Las variables se llaman por su papel (`--stock`, `--temperatura`, `--humedad`), así que `Graficas.jsx` no tiene ni un color escrito a mano: los lee del CSS.
- **El verde, el ámbar y el granate quedaron solo como estado** (listo, atención, error). El foco del teclado va de tierra, no de verde: tiene que verse igual sobre la barra naranja, sobre arena y sobre blanco, y gastar el verde ahí le quitaba el significado.
- **Una sola apariencia, clara**: fondo de arena clara, tarjetas blancas. No se sigue el modo oscuro del sistema (`color-scheme: light`).
- Tipografías: **Oswald** para títulos, rótulos, botones y cifras; **Nunito Sans** para el texto. Respaldos Trebuchet MS y Verdana, los mismos de las diapositivas, por si Google Fonts no carga.
- **La diapositiva no manda sobre la pantalla.** Se mira tres minutos desde lejos; esto se usa todos los días y de cerca. Donde chocan, gana el uso: las mayúsculas quedan para rótulos de una o dos palabras (etiquetas, menú, pestañas, cabeceras de tabla, insignias, título de página), y los títulos de tarjeta y los botones van en texto normal. Lo deshabilitado se pinta de arena, no se desvanece al 50 %, que parece roto.
- Los contrastes están **medidos**, no elegidos a ojo: todo el texto pasa 4.5:1 (lo más justo es el bloque de la sección activa, 4.65:1). Por eso el texto de los rótulos (`--rotulo`) es más oscuro que el adobe de las barras, y el botón primario lleva texto blanco y no crema.
- **Esquinas blandas por dentro, rectas en el borde**: `--radio: 10px` para tarjetas y bloques, `--radio-control: 6px` para botones y campos, y recto en lo que llega al borde de la pantalla (barra, aguayo, banda de foto), donde una curva solo deja asomar un triangulito de fondo. Sigue sin haber sombras ni degradados: la separación la hacen líneas de 1 px y barras de color de 4 px a la izquierda (el recurso de las tarjetas de la diapositiva).
- La franja de aguayo son **siete bandas y cuatro colores**, todos de la familia cálida (granate, naranja, naranja claro, ocre) y en espejo: oscuro a claro y de vuelta, que es como se lee una faja tejida. Sigue siendo un textil y ya no un arcoíris.
- El color es señal, no adorno: marca la sección activa, el estado y poco más. Las unidades nunca se transforman a mayúsculas (`g` es gramo, `G` no es nada): para eso está `.btn-valor`.
- El admin navega por una **barra lateral** fija con sus cuatro secciones; el cliente, con una cabecera delgada, porque tiene una sola pantalla.
- Las rejillas se calculan con el ancho disponible (`auto-fit`), no con el de la ventana: con la barra lateral el contenido mide bastante menos que la pantalla.

**Para la segunda entrega:** asociar cada usuario a una reserva.

## Hardware

| Componente | ESP32 |
|---|---|
| HX711 | DT a GPIO16, SCK a GPIO4 |
| MC-31 | GPIO27 con PULL_UP, y GND |
| DHT22 | GPIO15 |
| LED verde | GPIO25 |
| LED rojo | GPIO26 |
| Relé de la cerradura | GPIO33 en colector abierto, módulo JQC3F alimentado desde 3V3, pulso de 1,5 s |
| Zumbador activo | GPIO32, por transistor NPN con 1 kΩ en la base |

**Alimentación:** dos fuentes separadas, sin masa común. Cerradura solenoide con adaptador de 12 V a la pared; ESP32 y sensores con cargador de celular por USB. Lo único que une los dos circuitos es el relé, y mecánicamente. No proponer unirlas: el pico inverso del solenoide entraría a la placa.

## Convenciones

- Código, comentarios e interfaz en español.
- Los scripts de apoyo se hacen en Node. Para probar el firmware sí hay Python en la PC: se invoca con `py`, no con `python`.
- Cualquier cambio al backend o al SQL debe pasar `cd backend && npm test` (API real contra PGlite).
- Cualquier cambio al firmware debe pasar `py firmware/test_firmware.py`.
- Para ver algo funcionando sin Supabase ni placa: `cd backend && npm run demo`.
- Para una anomalía en vivo: `npm run simular-ws` y los comandos `d <g>`, `p` o `t <n>`.
