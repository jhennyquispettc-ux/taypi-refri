// Estructura de la aplicación.
//
// El administrador se mueve entre cuatro secciones todo el tiempo, así que
// tiene una barra lateral fija con las cuatro siempre a la vista. El cliente
// tiene una sola pantalla y le basta una cabecera delgada.
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.jsx';

// Franja de aguayo: el textil del comedor, tejido con la familia cálida de la
// marca (granate, naranja, ocre) y en espejo. Siete bandas, cuatro colores; los
// colores concretos están en estilos.css, acá solo va la cantidad de bandas.
export function Aguayo() {
  return (
    <div className="aguayo" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5, 6].map((i) => <span key={i} />)}
    </div>
  );
}

function Marca() {
  return (
    <NavLink to="/" className="marca">
      <img src="/favicon.svg" alt="" width="28" height="28" />
      <span>
        Taypi Refri
        <small>Taypi Uta</small>
      </span>
    </NavLink>
  );
}

const SECCIONES = [
  { a: '/', texto: 'Inicio', exacta: true },
  { a: '/admin', texto: 'Panel', exacta: true },
  { a: '/admin/cuentas', texto: 'Cuentas' },
  { a: '/admin/configuracion', texto: 'Equipo' },
];

export function Layout() {
  const { esAdmin, salir } = useAuth();

  if (!esAdmin) {
    return (
      <div className="app">
        <header className="cabecera">
          <Aguayo />
          <div className="cabecera-contenido">
            <Marca />
            <nav className="nav" aria-label="Principal">
              <button type="button" className="nav-salir" onClick={() => salir()}>Salir</button>
            </nav>
          </div>
        </header>
        <main className="contenido">
          <Outlet />
        </main>
      </div>
    );
  }

  return (
    <div className="app app-admin">
      <aside className="lateral">
        <Aguayo />
        <Marca />
        <nav className="nav-lateral" aria-label="Principal">
          {SECCIONES.map(({ a, texto, exacta }) => (
            <NavLink key={a} to={a} end={exacta}>{texto}</NavLink>
          ))}
        </nav>
        <button type="button" className="nav-salir" onClick={() => salir()}>Salir</button>
      </aside>
      <main className="contenido">
        <Outlet />
      </main>
    </div>
  );
}
