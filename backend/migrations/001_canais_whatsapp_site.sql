-- ==============================================================
-- Migration 001: Suporte a Canais (whatsapp / site),
-- Coleta de Nome no Site, Tokens de Widget e Duplicação de Fluxo
-- Segura e Idempotente: NÃO recria tabelas e NÃO apaga dados.
-- ==============================================================

-- 1. Fluxos: adicionar coluna Canal ('whatsapp' | 'site')
ALTER TABLE "Fluxos" ADD COLUMN IF NOT EXISTS "Canal" TEXT NOT NULL DEFAULT 'whatsapp';
UPDATE "Fluxos" SET "Canal" = 'whatsapp' WHERE "Canal" IS NULL OR TRIM("Canal") = '';

-- 2. Conversas: adicionar colunas de sessão, nome do visitante, status e variáveis
ALTER TABLE "Conversas" ALTER COLUMN "TelefoneUsuario" DROP NOT NULL;
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "Canal" TEXT NOT NULL DEFAULT 'whatsapp';
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "SessionId" TEXT;
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "NomeVisitante" TEXT;
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "AguardandoNome" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "Status" TEXT NOT NULL DEFAULT 'ativa';
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "VariaveisSessao" JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "EmAtendimentoHumano" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "JidOriginal" TEXT;

-- Garante que conversas antigas tenham status consistente
UPDATE "Conversas"
SET "Status" = CASE WHEN "Finalizada" = true THEN 'finalizada' ELSE 'ativa' END
WHERE "Status" IS NULL OR TRIM("Status") = '';

-- 3. Histórico de Mensagens: adicionar coluna Remetente ('bot' | 'visitante' | 'funcionario')
ALTER TABLE "HistoricoMensagens" ADD COLUMN IF NOT EXISTS "Remetente" TEXT NOT NULL DEFAULT 'bot';
UPDATE "HistoricoMensagens"
SET "Remetente" = CASE WHEN "Direcao" = 'entrada' THEN 'visitante' ELSE 'bot' END
WHERE "Remetente" IS NULL OR TRIM("Remetente") = '';

-- 4. Tabela de Tokens do Widget (sempre vinculados ao canal 'site')
CREATE TABLE IF NOT EXISTS "WidgetTokens" (
  "Id" SERIAL PRIMARY KEY,
  "Token" TEXT UNIQUE NOT NULL,
  "Canal" TEXT NOT NULL DEFAULT 'site',
  "Ativo" BOOLEAN NOT NULL DEFAULT true,
  "CriadoEm" TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO "WidgetTokens" ("Token", "Canal", "Ativo")
VALUES ('widget-site-publico', 'site', true)
ON CONFLICT ("Token") DO NOTHING;

-- 5. Índices para buscas rápidas por canal e sessão
CREATE INDEX IF NOT EXISTS "idx_fluxos_canal" ON "Fluxos"("Canal");
CREATE INDEX IF NOT EXISTS "idx_conversas_session_canal" ON "Conversas"("SessionId", "Canal");
CREATE INDEX IF NOT EXISTS "idx_conversas_ultima_interacao" ON "Conversas"("DataUltimaInteracao" DESC);
