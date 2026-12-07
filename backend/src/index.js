import { cargarConfig } from './config.js';
import { conectar } from './db.js';
import { configurarAuth } from './auth.js';
import { crearApp } from './app.js';
import { montarWebSocket } from './ws.js';
import { aplicarMigraciones } from './migraciones.js';

const config = cargarConfig();
conectar(config.databaseUrl);
configurarAuth(config);

// Antes de aceptar tráfico: así el código nuevo nunca corre contra el esquema
// viejo después de un despliegue.
await aplicarMigraciones();

const servidor = crearApp(config).listen(config.puerto, () => {
  console.log(`Taypi Refri API escuchando en el puerto ${config.puerto}`);
});
montarWebSocket(servidor, config);
