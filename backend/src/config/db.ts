import { Pool } from 'pg';
import { config } from './env';

export let isDbConnected = false;

const isSupabaseOrCloud = 
  config.databaseUrl.includes('supabase.co') || 
  config.databaseUrl.includes('supabase.com') ||
  config.databaseUrl.includes('pooler.supabase.com') ||
  config.databaseUrl.includes('sslmode=require') ||
  process.env.NODE_ENV === 'production' ||
  Boolean(process.env.VERCEL);

export const pool = new Pool({
  connectionString: config.databaseUrl,
  connectionTimeoutMillis: 5000,
  ssl: isSupabaseOrCloud ? { rejectUnauthorized: false } : undefined,
});

pool.on('error', (err) => {
  console.error('Erro inesperado no cliente PostgreSQL do pool:', err);
});

let connectionPromise: Promise<boolean> | null = null;

export async function testConnection(): Promise<boolean> {
  if (isDbConnected) return true;
  if (connectionPromise) return connectionPromise;

  connectionPromise = (async () => {
    try {
      const client = await pool.connect();
      const res = await client.query('SELECT NOW()');

      // Garante que colunas, tabelas e migration de canais existam no PostgreSQL / Supabase
      try {
        await client.query(`
          ALTER TABLE "Fluxos" ADD COLUMN IF NOT EXISTS "Canal" TEXT NOT NULL DEFAULT 'whatsapp';
          UPDATE "Fluxos" SET "Canal" = 'whatsapp' WHERE "Canal" IS NULL OR TRIM("Canal") = '';

          ALTER TABLE "Conversas" ALTER COLUMN "TelefoneUsuario" DROP NOT NULL;
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "Canal" TEXT NOT NULL DEFAULT 'whatsapp';
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "SessionId" TEXT;
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "NomeVisitante" TEXT;
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "AguardandoNome" BOOLEAN NOT NULL DEFAULT false;
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "Status" TEXT NOT NULL DEFAULT 'ativa';
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "VariaveisSessao" JSONB NOT NULL DEFAULT '{}'::jsonb;
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "EmAtendimentoHumano" BOOLEAN NOT NULL DEFAULT false;
          ALTER TABLE "Conversas" ADD COLUMN IF NOT EXISTS "JidOriginal" TEXT;

          ALTER TABLE "HistoricoMensagens" ADD COLUMN IF NOT EXISTS "Remetente" TEXT NOT NULL DEFAULT 'bot';
          ALTER TABLE "FluxoMensagens" ADD COLUMN IF NOT EXISTS "Titulo" TEXT NOT NULL DEFAULT '';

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

          CREATE TABLE IF NOT EXISTS "BaileysAuth" (
            "Key" TEXT PRIMARY KEY,
            "Value" TEXT NOT NULL,
            "UpdatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
          );

          CREATE INDEX IF NOT EXISTS "idx_fluxos_canal" ON "Fluxos"("Canal");
          CREATE INDEX IF NOT EXISTS "idx_conversas_session_canal" ON "Conversas"("SessionId", "Canal");
          CREATE INDEX IF NOT EXISTS "idx_conversas_ultima_interacao" ON "Conversas"("DataUltimaInteracao" DESC);
        `);

        // Duplicação automática do fluxo WhatsApp para canal 'site' caso ainda não exista fluxo de Site
        const siteFluxoCheck = await client.query(`SELECT "Id" FROM "Fluxos" WHERE "Canal" = 'site' LIMIT 1`);
        if ((siteFluxoCheck.rowCount ?? 0) === 0) {
          const waFluxoRes = await client.query(
            `SELECT "Id", "Nome" FROM "Fluxos" WHERE "Canal" = 'whatsapp' ORDER BY "EhPadrao" DESC, "Status" DESC, "Id" ASC LIMIT 1`
          );
          if ((waFluxoRes.rowCount ?? 0) > 0) {
            const origem = waFluxoRes.rows[0];
            const nomeCopia = `${origem.Nome} - Site`;
            await client.query('BEGIN');
            try {
              const novoFluxoRes = await client.query(
                `INSERT INTO "Fluxos" ("Nome", "Canal", "Status", "DataCriacao", "EhPadrao") VALUES ($1, 'site', true, NOW(), true) RETURNING "Id"`,
                [nomeCopia]
              );
              const novoFluxoId = novoFluxoRes.rows[0].Id;

              const nosOrigRes = await client.query(
                `SELECT fm."Id", fm."Titulo", fm."EhInicio", fm."PosX", fm."PosY", fm."ProximaFluxoMensagemId", m."Conteudo"
                 FROM "FluxoMensagens" fm
                 JOIN "Mensagens" m ON m."Id" = fm."MensagemId"
                 WHERE fm."FluxoId" = $1
                 ORDER BY fm."Id" ASC`,
                [origem.Id]
              );

              const mapaNos = new Map<number, number>();
              for (const no of nosOrigRes.rows) {
                const msgIns = await client.query(
                  `INSERT INTO "Mensagens" ("Conteudo") VALUES ($1) RETURNING "Id"`,
                  [no.Conteudo]
                );
                const noIns = await client.query(
                  `INSERT INTO "FluxoMensagens" ("FluxoId", "MensagemId", "Titulo", "EhInicio", "PosX", "PosY", "ProximaFluxoMensagemId")
                   VALUES ($1, $2, $3, $4, $5, $6, NULL) RETURNING "Id"`,
                  [novoFluxoId, msgIns.rows[0].Id, no.Titulo || '', no.EhInicio, no.PosX, no.PosY]
                );
                mapaNos.set(no.Id, noIns.rows[0].Id);
              }

              for (const no of nosOrigRes.rows) {
                if (no.ProximaFluxoMensagemId && mapaNos.has(no.ProximaFluxoMensagemId)) {
                  await client.query(
                    `UPDATE "FluxoMensagens" SET "ProximaFluxoMensagemId" = $1 WHERE "Id" = $2`,
                    [mapaNos.get(no.ProximaFluxoMensagemId), mapaNos.get(no.Id)]
                  );
                }
              }

              const respOrigRes = await client.query(
                `SELECT r."FluxoMensagemAtualId", r."PalavraChave", r."ProximaFluxoMensagemId"
                 FROM "Respostas" r
                 JOIN "FluxoMensagens" fm ON fm."Id" = r."FluxoMensagemAtualId"
                 WHERE fm."FluxoId" = $1
                 ORDER BY r."Id" ASC`,
                [origem.Id]
              );

              for (const r of respOrigRes.rows) {
                const novoAtual = mapaNos.get(r.FluxoMensagemAtualId);
                const novoDest = mapaNos.get(r.ProximaFluxoMensagemId);
                if (novoAtual && novoDest) {
                  await client.query(
                    `INSERT INTO "Respostas" ("FluxoMensagemAtualId", "PalavraChave", "ProximaFluxoMensagemId") VALUES ($1, $2, $3)`,
                    [novoAtual, r.PalavraChave, novoDest]
                  );
                }
              }

              await client.query('COMMIT');
              console.log(`✅ Fluxo Site criado automaticamente a partir do WhatsApp: "${nomeCopia}" (ID ${novoFluxoId})`);
            } catch (dupErr: any) {
              await client.query('ROLLBACK');
              console.warn('Aviso ao duplicar fluxo para canal site:', dupErr.message);
            }
          }
        }
      } catch (migErr: any) {
        console.warn('Aviso ao verificar colunas no banco:', migErr.message);
      }

      client.release();
      isDbConnected = true;
      console.log('✅ Conexão com o PostgreSQL estabelecida com sucesso:', res.rows[0].now);
      return true;
    } catch (err: any) {
      isDbConnected = false;
      console.warn('⚠️ Atenção: Não foi possível conectar ao PostgreSQL:', err.message);
      console.warn('💡 Usando armazenamento em memória temporário para permitir testes e uso imediato.');
      return false;
    } finally {
      connectionPromise = null;
    }
  })();

  return connectionPromise;
}
