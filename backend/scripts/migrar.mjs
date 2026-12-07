// Aplica las migraciones a mano, sin levantar el servidor.
//
// Normalmente no hace falta: el backend las aplica solo al arrancar. Sirve
// para adelantarse desde la PC, o para apuntar a otra base:
//
//   npm run migrar                                  (la DATABASE_URL del .env)
//   DATABASE_URL="postgresql://…" npm run migrar    (otra base, p. ej. Supabase)
import { conectar } from '../src/db.js';
import { aplicarMigraciones } from '../src/migraciones.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Falta DATABASE_URL (en backend/.env o como variable de entorno).');
  process.exit(1);
}

// Sin la contraseña ni el host completo: solo para saber a dónde se apuntó.
console.log(`Base: ${url.replace(/\/\/[^@]*@/, '//…@').split('?')[0]}`);

conectar(url);
const { error } = await aplicarMigraciones();
process.exit(error ? 1 : 0);
