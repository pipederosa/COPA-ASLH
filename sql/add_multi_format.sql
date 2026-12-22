-- ============================================================
--  Campeonatos multi-modalidad (Flota + Round Robin + Equipos + Medal Race)
--  Ejecutar UNA vez en Supabase > SQL Editor
-- ============================================================

-- Tipo de campeonato: 'classic' (el de siempre) o 'multi'
ALTER TABLE championships ADD COLUMN IF NOT EXISTS format_type TEXT DEFAULT 'classic';

-- Configuración y resultados de cada campeonato multi-modalidad
CREATE TABLE IF NOT EXISTS multi_formats (
  championship_id UUID PRIMARY KEY REFERENCES championships(id) ON DELETE CASCADE,
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  state JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE multi_formats ENABLE ROW LEVEL SECURITY;
CREATE POLICY "public read multi_formats" ON multi_formats FOR SELECT USING (true);
CREATE POLICY "auth write multi_formats" ON multi_formats FOR ALL USING (auth.role() = 'authenticated');
