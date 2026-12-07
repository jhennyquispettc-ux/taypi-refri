-- =====================================================================
-- Taypi Refri - Migración 02
--   a) El peso del producto deja de estar quemado en el firmware.
--   b) Se guarda la medición en gramos, no solo su interpretación.
--   c) Tablas de la capa de autodiagnóstico.
--
-- Ejecutar completo en el SQL Editor de Supabase, después de esquema.sql.
-- Es aditiva: no borra ni cambia nada de lo que ya existe.
-- =====================================================================

-- ---------------------------------------------------------------------
-- a) Gramos en las lecturas
--
-- El nodo mandaba solo el conteo ya redondeado. Se guarda también la
-- medición cruda por dos razones:
--   1. Con los gramos se puede recalcular el conteo si cambia el producto.
--      Con el conteo guardado bajo un peso equivocado, el dato se pierde.
--   2. Una deriva de la balanza solo se ve en los gramos: el redondeo al
--      entero la esconde, y es justo lo que el detector necesita vigilar.
-- ---------------------------------------------------------------------
alter table lecturas add column if not exists gramos numeric(10, 2);

-- ---------------------------------------------------------------------
-- b) Productos
--
-- El peso unitario es una regla de negocio: vive acá, no en config.py.
-- La calibración de la balanza (OFFSET, ESCALA) se queda en el ESP32
-- porque es física de esa celda de carga, no del negocio.
-- ---------------------------------------------------------------------
create table if not exists productos (
  id             serial primary key,
  nombre         text not null unique,
  peso_unitario  numeric(8, 2) not null check (peso_unitario > 0),  -- gramos por unidad
  tolerancia_g   numeric(7, 2) not null default 30 check (tolerancia_g > 0),
  activo         boolean not null default false,
  creado_en      timestamptz not null default now()
);

-- Un solo producto activo a la vez: la maqueta tiene una sola celda de
-- carga, así que solo se puede pesar un producto. Mismo recurso que
-- turnos_un_activo: la restricción la garantiza la base, no el código.
create unique index if not exists productos_un_activo on productos ((true)) where activo;

-- ---------------------------------------------------------------------
-- c) Autodiagnóstico
-- ---------------------------------------------------------------------

-- Anomalías detectadas. Se guardan con el valor medido y el esperado para
-- poder explicar cada aviso, en vez de solo avisar.
create table if not exists anomalias (
  id           bigserial primary key,
  tipo         text not null,
  severidad    text not null default 'aviso' check (severidad in ('aviso', 'grave')),
  detalle      text not null,
  valor        numeric(12, 4),
  esperado     numeric(12, 4),
  creado_en    timestamptz not null default now(),
  resuelta_en  timestamptz
);
create index if not exists anomalias_creado_en on anomalias (creado_en desc);
-- Una anomalía del mismo tipo no se repite mientras la anterior siga abierta
create unique index if not exists anomalias_una_abierta_por_tipo
  on anomalias (tipo) where resuelta_en is null;

-- Parámetros aprendidos del histórico de lecturas. No se escriben a mano:
-- los calcula backend/scripts/entrenar-anomalias.mjs sobre datos reales.
create table if not exists anomalias_modelo (
  clave         text primary key,
  valor         numeric(14, 5) not null,
  n_muestras    int,
  entrenado_en  timestamptz not null default now()
);

-- Supabase expone el esquema public por su API REST: RLS activado sin
-- políticas, igual que el resto. Solo entra el backend.
alter table productos        enable row level security;
alter table anomalias        enable row level security;
alter table anomalias_modelo enable row level security;

-- ---------------------------------------------------------------------
-- El producto con el que venía quemado el firmware, para no perder
-- continuidad con las lecturas que ya están guardadas.
-- ---------------------------------------------------------------------
insert into productos (nombre, peso_unitario, tolerancia_g, activo)
values ('Coca-Cola 300 ml (vidrio)', 362.04, 30, true)
on conflict (nombre) do nothing;
