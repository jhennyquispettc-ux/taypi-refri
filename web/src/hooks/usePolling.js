// Ejecuta fn cada `ms` milisegundos mientras la pestaña esté visible.
// - Espera a que termine una consulta antes de programar la siguiente (no se encimen).
// - Al volver a la pestaña consulta de inmediato.
// - Consulta también en cuanto el backend avisa por WebSocket que algo cambió,
//   así no hay que esperar al siguiente turno. El polling queda de respaldo.
// - Si cambia `clave` (por ejemplo el rango de la gráfica) reinicia el ciclo.
// - Si `activo` es false no hace nada.
import { useEffect, useRef } from 'react';
import { alCambiar } from '../lib/avisos.js';

export function usePolling(fn, ms, { clave, activo = true } = {}) {
  const fnRef = useRef(fn);
  useEffect(() => {
    fnRef.current = fn;
  });

  useEffect(() => {
    if (!activo) return undefined;
    let vivo = true;
    let corriendo = false;
    let timer = null;

    const tick = async () => {
      clearTimeout(timer);
      if (!vivo || document.hidden || corriendo) return;
      corriendo = true;
      try {
        await fnRef.current();
      } catch {
        // cada componente maneja sus errores dentro de fn
      } finally {
        corriendo = false;
      }
      if (vivo && !document.hidden) timer = setTimeout(tick, ms);
    };

    const alCambiarVisibilidad = () => {
      if (document.hidden) clearTimeout(timer);
      else tick();
    };

    document.addEventListener('visibilitychange', alCambiarVisibilidad);
    const darDeBaja = alCambiar(tick);
    tick();
    return () => {
      vivo = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', alCambiarVisibilidad);
      darDeBaja();
    };
  }, [ms, clave, activo]);
}
