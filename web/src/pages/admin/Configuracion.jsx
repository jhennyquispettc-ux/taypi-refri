// Configuración del equipo.
//
// Pestaña "Producto": el peso de una unidad dejó de estar quemado en
// firmware/config.py. Se configura acá y surte efecto en la lectura siguiente,
// sin reprogramar la placa con Thonny.
//
// Pestaña "Autodiagnóstico": lo que el detector encontró, y los umbrales que
// aprendió del histórico de lecturas.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api.js';
import { fechaHora, plural } from '../../lib/formato.js';
import { Aviso, Cargando, Insignia, MensajeError } from '../../components/Comunes.jsx';
import { useConsulta } from '../../hooks/useConsulta.js';

const g = (n, decimales = 1) =>
  (Number.isFinite(n) ? `${n.toFixed(decimales)} g` : '—');

// Los tipos se guardan como clave técnica para poder consultarlos; acá se
// traducen a algo que el personal del restaurante entienda sin explicación.
const TITULOS = {
  peso_fuera_de_multiplo: 'El peso no es múltiplo del producto',
  peso_inestable: 'El peso se mueve con la puerta cerrada',
  sensor_pegado: 'La balanza dejó de responder',
  clima_pegado: 'El sensor de temperatura dejó de responder',
  temperatura_subiendo: 'La temperatura está subiendo',
  apertura_sin_turno: 'Abrieron el refrigerador sin turno',
};

const titulo = (tipo) => TITULOS[tipo] ?? tipo.replace(/_/g, ' ');

export default function Configuracion() {
  const [pestana, setPestana] = useState('producto');
  const estado = useConsulta('/admin/estado', 2000);
  const resumen = estado.datos?.anomalias;
  const pendientes = (resumen?.graves ?? 0) + (resumen?.avisos ?? 0);

  return (
    <section>
      <h1 className="titulo-pagina">Configuración del equipo</h1>

      <div className="pestanas" role="tablist">
        {[
          ['producto', 'Producto en la balanza', null],
          ['diagnostico', 'Autodiagnóstico', pendientes],
        ].map(([clave, texto, cuenta]) => (
          <button
            key={clave}
            type="button"
            role="tab"
            aria-selected={pestana === clave}
            className={pestana === clave ? 'activo' : ''}
            onClick={() => setPestana(clave)}
          >
            {texto} {cuenta > 0 && <span className="contador">{cuenta}</span>}
          </button>
        ))}
      </div>

      {pestana === 'producto'
        ? <Producto lectura={estado.datos?.lectura} activo={estado.datos?.producto} />
        : <Diagnostico />}
    </section>
  );
}

// =====================================================================
function Producto({ lectura, activo }) {
  const [lista, setLista] = useState(null);
  const [error, setError] = useState(null);
  const [aviso, setAviso] = useState(null);
  const [ocupado, setOcupado] = useState(false);
  const [editando, setEditando] = useState(null);     // id del producto en edición
  const [peso, setPeso] = useState('');
  const [unidades, setUnidades] = useState('');
  const [confirmandoTara, setConfirmandoTara] = useState(false);
  const [nuevo, setNuevo] = useState({ nombre: '', peso_unitario: '', tolerancia_g: '30' });

  const cargar = useCallback(async () => {
    try {
      setLista(await api('/admin/productos'));
      setError(null);
    } catch (e) {
      setError(e);
    }
  }, []);

  useEffect(() => { cargar(); }, [cargar]);

  async function accion(fn, exito) {
    setOcupado(true);
    setAviso(null);
    try {
      await fn();
      await cargar();
      if (exito) setAviso({ tipo: 'ok', texto: exito });
    } catch (e) {
      setAviso({ tipo: 'error', texto: e.message });
    } finally {
      setOcupado(false);
    }
  }

  const crear = (e) => {
    e.preventDefault();
    accion(async () => {
      await api('/admin/productos', {
        method: 'POST',
        body: {
          nombre: nuevo.nombre.trim(),
          peso_unitario: Number(nuevo.peso_unitario),
          tolerancia_g: Number(nuevo.tolerancia_g),
        },
      });
      setNuevo({ nombre: '', peso_unitario: '', tolerancia_g: '30' });
    }, 'Producto agregado.');
  };

  const guardarPeso = (p) => accion(async () => {
    await api(`/admin/productos/${p.id}`, { method: 'PATCH', body: { peso_unitario: Number(peso) } });
    setEditando(null);
  }, `Peso de ${p.nombre} actualizado.`);

  const pesar = () => accion(async () => {
    const r = await api(`/admin/productos/${activo.id}/pesar`, {
      method: 'POST',
      body: { unidades: Number(unidades) },
    });
    setUnidades('');
    setAviso({
      tipo: 'ok',
      texto: `La balanza midió ${g(r.medido_g)} entre ${r.unidades} unidades: `
        + `${r.peso_unitario} g cada una.`,
    });
  });

  // Rehacer el cero de la balanza. El backend se niega si hay un turno activo
  // o si el estante no está vacío, así que acá basta con avisar y confirmar.
  const tarar = () => accion(async () => {
    const r = await api('/admin/balanza/tara', { method: 'POST' });
    setConfirmandoTara(false);
    setAviso({
      tipo: r.guardado ? 'ok' : 'alerta',
      texto: `Cero rehecho: marcaba ${g(r.antes)} y ahora marca ${g(r.ahora)}.`
        + (r.guardado ? '' : ' No se pudo guardar en la placa: se perderá al reiniciarla.'),
    });
  });

  // El sobrante respecto al múltiplo más cercano: si crece, o el producto
  // configurado no es el que está en el estante, o la balanza se desvió.
  const gramos = lectura?.gramos;
  const pesoUnidad = activo?.peso_unitario;
  const hayMedida = Number.isFinite(gramos) && Number.isFinite(pesoUnidad) && pesoUnidad > 0;
  const unidadesAhora = hayMedida ? Math.max(0, Math.round(gramos / pesoUnidad)) : null;
  const sobrante = hayMedida ? gramos - unidadesAhora * pesoUnidad : null;
  const fueraDeRango = hayMedida && activo && Math.abs(sobrante) > activo.tolerancia_g;

  return (
    <>
      {aviso && <Aviso tipo={aviso.tipo} alCerrar={() => setAviso(null)}>{aviso.texto}</Aviso>}
      <MensajeError error={error} alReintentar={cargar} />

      <div className="tarjeta">
        <h2 className="tarjeta-titulo">Lo que la balanza mide ahora</h2>
        {!lectura?.en_linea && (
          <Aviso tipo="alerta">
            El nodo no está enviando lecturas. Lo que se ve abajo es la última que llegó.
          </Aviso>
        )}
        <div className="kpis">
          <div className="kpi">
            <span className="kpi-etiqueta">Peso en el estante</span>
            <span className="kpi-valor">{g(gramos)}</span>
          </div>
          <div className="kpi">
            <span className="kpi-etiqueta">Producto configurado</span>
            <span className="kpi-valor">{activo ? `${activo.peso_unitario} g` : '—'}</span>
            <span className="kpi-detalle">{activo?.nombre ?? 'Ninguno activo'}</span>
          </div>
          <div className="kpi kpi-ok">
            <span className="kpi-etiqueta">Unidades</span>
            <span className="kpi-valor">{unidadesAhora ?? '—'}</span>
            <span className="kpi-detalle">lo que se cobra</span>
          </div>
          <div className={`kpi ${fueraDeRango ? 'kpi-error' : ''}`}>
            <span className="kpi-etiqueta">Sobrante</span>
            <span className="kpi-valor">{g(sobrante)}</span>
            <span className="kpi-detalle">
              {activo ? `tolerancia ±${activo.tolerancia_g} g` : 'sin producto activo'}
            </span>
          </div>
        </div>

        {fueraDeRango && (
          <Aviso tipo="error">
            El peso no es un múltiplo del producto configurado. O en el estante hay otra bebida,
            o una unidad está mal apoyada, o el cero de la balanza se corrió. Mientras siga así,
            los conteos no son confiables.
          </Aviso>
        )}

        {!activo && (
          <p className="nota">
            Sin producto activo, el conteo lo calcula el ESP32 con el peso de respaldo que tiene
            quemado. Elegí un producto abajo para que la cuenta la haga el servidor.
          </p>
        )}
      </div>

      <div className="tarjeta">
        <h2 className="tarjeta-titulo">El cero de la balanza</h2>
        <p className="nota">
          La celda se desvía con el tiempo y con la temperatura. Si con el estante vacío marca
          algo distinto de cero, ese sobrante se suma a todas las lecturas y termina moviendo
          los conteos. Tarar vuelve a fijar el cero. No cambia el peso de ningún producto.
        </p>

        {!confirmandoTara ? (
          <button
            type="button" className="btn" disabled={ocupado}
            onClick={() => setConfirmandoTara(true)}
          >
            Hacer tara
          </button>
        ) : (
          <>
            <Aviso tipo="alerta">
              Saca todo del estante antes de seguir: lo que haya encima en este momento pasa
              a valer cero.
            </Aviso>
            <div className="filtros">
              <button type="button" className="btn btn-primario" disabled={ocupado} onClick={tarar}>
                {ocupado ? 'Tarando…' : 'El estante está vacío, tarar'}
              </button>
              <button
                type="button" className="btn" disabled={ocupado}
                onClick={() => setConfirmandoTara(false)}
              >
                Cancelar
              </button>
            </div>
          </>
        )}
      </div>

      {activo && (
        <div className="tarjeta">
          <h2 className="tarjeta-titulo">Calcular el peso desde la balanza</h2>
          <p className="nota">
            Poné unidades en el estante, decí cuántas son, y el peso unitario sale de la propia
            balanza. Evita buscarlo en una etiqueta y evita el error de tipeo, que acá se paga
            con cobros equivocados.
          </p>
          <div className="filtros">
            <input
              type="number" className="campo" min="1" max="100" placeholder="¿Cuántas unidades hay?"
              value={unidades} onChange={(e) => setUnidades(e.target.value)}
            />
            <button
              type="button" className="btn btn-primario"
              disabled={ocupado || !unidades || Number(unidades) < 1}
              onClick={pesar}
            >
              Calcular para {activo.nombre}
            </button>
          </div>
        </div>
      )}

      <div className="tarjeta">
        <h2 className="tarjeta-titulo">Productos</h2>
        {lista === null ? <Cargando /> : (
          <div className="tabla-scroll">
            <table className="tabla">
              <thead>
                <tr>
                  <th>Producto</th>
                  <th>Peso unitario</th>
                  <th>Tolerancia</th>
                  <th>En la balanza</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {lista.map((p) => (
                  <tr key={p.id}>
                    <td>{p.nombre}</td>
                    <td>
                      {editando === p.id ? (
                        <span className="pila">
                          <input
                            type="number" className="campo" step="0.01" min="0.01"
                            value={peso} onChange={(e) => setPeso(e.target.value)}
                          />
                          <button
                            type="button" className="btn btn-chico btn-primario"
                            disabled={ocupado || !(Number(peso) > 0)}
                            onClick={() => guardarPeso(p)}
                          >
                            Guardar
                          </button>
                          <button
                            type="button" className="btn btn-chico"
                            onClick={() => setEditando(null)}
                          >
                            Cancelar
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button" className="btn btn-chico btn-valor"
                          onClick={() => { setEditando(p.id); setPeso(String(p.peso_unitario)); }}
                        >
                          {p.peso_unitario} g
                        </button>
                      )}
                    </td>
                    <td>±{p.tolerancia_g} g</td>
                    <td>
                      {p.activo
                        ? <Insignia tipo="ok">Sí</Insignia>
                        : (
                          <button
                            type="button" className="btn btn-chico" disabled={ocupado}
                            onClick={() => accion(
                              () => api(`/admin/productos/${p.id}/activar`, { method: 'POST' }),
                              `Ahora se cuenta ${p.nombre}.`,
                            )}
                          >
                            Usar este
                          </button>
                        )}
                    </td>
                    <td>
                      {!p.activo && (
                        <button
                          type="button" className="btn btn-chico btn-peligro" disabled={ocupado}
                          onClick={() => accion(
                            () => api(`/admin/productos/${p.id}`, { method: 'DELETE' }),
                            `${p.nombre} eliminado.`,
                          )}
                        >
                          Borrar
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="nota">
          Solo puede haber un producto en la balanza a la vez, porque la maqueta tiene una sola
          celda de carga. Lo garantiza un índice único en la base de datos, no el código.
        </p>
      </div>

      <div className="tarjeta">
        <h2 className="tarjeta-titulo">Agregar un producto</h2>
        <form onSubmit={crear} className="filtros">
          <input
            type="text" className="campo" placeholder="Nombre, por ejemplo Cerveza 1 L"
            maxLength={80} required
            value={nuevo.nombre} onChange={(e) => setNuevo({ ...nuevo, nombre: e.target.value })}
          />
          <input
            type="number" className="campo" step="0.01" min="0.01" placeholder="Gramos por unidad"
            required
            value={nuevo.peso_unitario}
            onChange={(e) => setNuevo({ ...nuevo, peso_unitario: e.target.value })}
          />
          <input
            type="number" className="campo" step="0.5" min="0.5" placeholder="Tolerancia en gramos"
            required
            value={nuevo.tolerancia_g}
            onChange={(e) => setNuevo({ ...nuevo, tolerancia_g: e.target.value })}
          />
          <button type="submit" className="btn btn-primario" disabled={ocupado}>Agregar</button>
        </form>
        <p className="nota">
          La tolerancia es cuánto puede variar una unidad respecto de su peso nominal. En botellas
          de vidrio conviene dejarla amplia: el vidrio no es parejo entre unidades.
        </p>
      </div>
    </>
  );
}

// =====================================================================
function Diagnostico() {
  const anomalias = useConsulta('/admin/anomalias', 5000);
  const [modelo, setModelo] = useState(null);
  const [ocupado, setOcupado] = useState(false);

  useEffect(() => {
    api('/admin/anomalias/modelo')
      .then(setModelo)
      .catch(() => setModelo({ umbrales: [], simuladas: 0 }));
  }, []);

  async function resolver(id) {
    setOcupado(true);
    try {
      await api(`/admin/anomalias/${id}/resolver`, { method: 'POST' });
      await anomalias.recargar();
    } finally {
      setOcupado(false);
    }
  }

  const lista = anomalias.datos ?? [];
  const abiertas = lista.filter((a) => !a.resuelta_en);
  const cerradas = lista.filter((a) => a.resuelta_en);

  return (
    <>
      <MensajeError error={anomalias.error} alReintentar={anomalias.recargar} />

      <div className="tarjeta">
        <h2 className="tarjeta-titulo">
          {abiertas.length === 0
            ? 'Sin anomalías abiertas'
            : `${plural(abiertas.length, 'anomalía', 'anomalías')} sin revisar`}
        </h2>

        {anomalias.cargando && <Cargando />}

        {!anomalias.cargando && abiertas.length === 0 && (
          <p className="nota">
            El detector vigila el peso, la temperatura y la puerta en cada lectura. Que no haya
            nada acá significa que la medición se comporta como aprendió que es normal.
          </p>
        )}

        {abiertas.map((a) => (
          <div key={a.id} className={`aviso aviso-${a.severidad === 'grave' ? 'error' : 'alerta'}`}>
            <span>
              <strong>{titulo(a.tipo)}</strong> · {fechaHora(a.creado_en)}
              <br />
              {a.detalle}
              {Number.isFinite(a.valor) && Number.isFinite(a.esperado) && (
                <>
                  <br />
                  <small>Medido {a.valor} · tolerado {a.esperado}</small>
                </>
              )}
            </span>
            <button
              type="button" className="btn btn-chico" disabled={ocupado}
              onClick={() => resolver(a.id)}
            >
              Ya lo revisé
            </button>
          </div>
        ))}
      </div>

      {cerradas.length > 0 && (
        <div className="tarjeta">
          <h2 className="tarjeta-titulo">Historial</h2>
          <div className="tabla-scroll">
            <table className="tabla">
              <thead>
                <tr><th>Qué</th><th>Cuándo</th><th>Resuelta</th></tr>
              </thead>
              <tbody>
                {cerradas.slice(0, 30).map((a) => (
                  <tr key={a.id}>
                    <td>{titulo(a.tipo)}</td>
                    <td>{fechaHora(a.creado_en)}</td>
                    <td>{fechaHora(a.resuelta_en)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="tarjeta">
        <h2 className="tarjeta-titulo">Umbrales aprendidos</h2>
        {modelo === null && <Cargando />}
        {modelo !== null && modelo.umbrales.length === 0 && (
          <p className="nota">
            Todavía sin entrenar: el detector usa valores por defecto conservadores. Para que
            aprenda de las lecturas reales, dejá el nodo funcionando un rato y ejecutá
            <code> cd backend &amp;&amp; npm run entrenar -- --escribir</code>.
          </p>
        )}
        {modelo !== null && modelo.umbrales.length > 0 && (
          <>
            {modelo.simuladas > 0 && (
              <div className="aviso aviso-alerta">
                <span>
                  El histórico incluye <strong>{modelo.simuladas.toLocaleString('es-BO')} lecturas
                  simuladas</strong>, cargadas para poder mostrar el detector antes de tener datos
                  reales. Los umbrales se calculan igual, pero no están medidos sobre este
                  refrigerador. Para borrarlas:
                  <code> npm run simular-historial -- --deshacer</code>
                </span>
              </div>
            )}
            <div className="tabla-scroll">
              <table className="tabla">
                <thead>
                  <tr><th>Umbral</th><th>Valor</th><th>Muestras</th><th>Entrenado</th></tr>
                </thead>
                <tbody>
                  {modelo.umbrales.map((m) => (
                    <tr key={m.clave}>
                      <td>{m.clave.replace(/_/g, ' ')}</td>
                      <td>{m.valor}</td>
                      <td>{m.n_muestras ?? 'de diseño'}</td>
                      <td>{fechaHora(m.entrenado_en)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="nota">
              Ningún umbral está elegido a mano: todos salen de la distribución de las lecturas
              normales del propio refrigerador. No hay lecturas etiquetadas como anómalas, así que
              lo que se modela es el comportamiento normal y se marca lo que se sale: eso es
              detección de anomalías no supervisada.
            </p>
          </>
        )}
      </div>
    </>
  );
}
