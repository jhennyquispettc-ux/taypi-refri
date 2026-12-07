-- =====================================================================
-- Taypi Refri - Migración 03: marcar las lecturas simuladas
--
-- El detector de anomalías aprende sus umbrales del histórico del propio
-- refrigerador. Uno recién instalado no tiene histórico, así que para poder
-- enseñarlo funcionando se carga uno simulado
-- (`npm run simular-historial`).
--
-- Esa bandera tiene que estar en la base y no en un archivo aparte por dos
-- razones: permite borrar exactamente las lecturas simuladas y ninguna otra,
-- y permite que la web avise que los umbrales no se aprendieron solo de
-- datos reales. Un número que parece medido y no lo es es peor que no tener
-- el número.
--
-- Aditiva e idempotente: el backend la aplica sola al arrancar.
-- =====================================================================

alter table lecturas add column if not exists simulado boolean not null default false;

-- Solo se consulta para contarlas y para borrarlas, y son pocas frente al
-- total: un índice parcial alcanza y no pesa en las inserciones normales.
create index if not exists lecturas_simuladas on lecturas (creado_en) where simulado;
