import { pool, isDbConnected } from '../config/db';
import { CanalTipo, Fluxo, FluxoBuilderViewModel, NoBuilder, RespostaBot } from '../types';
import { memoryStore } from './MemoryStore';
import { verificarCorrespondenciaFuzzy, normalizarEntradaMunicipe } from '../utils/ptBrSpellCorrector';

const LIMITE_MENSAGENS_POR_PASSO = 10;
const COMANDOS_REINICIO = ['menu', 'reiniciar', 'recomecar', 'recomeçar', 'inicio', 'início', 'voltar'];
const COMANDOS_SAIDA = ['sair', 'encerrar', 'finalizar'];

export function normalizarCanal(canal?: string | null): CanalTipo {
  return (canal || '').trim().toLowerCase() === 'site' ? 'site' : 'whatsapp';
}

export function validarNomeVisitante(entrada?: string | null): { valido: boolean; nomeLimpo: string } {
  const limpo = (entrada || '').trim().replace(/\s+/g, ' ');
  const lower = limpo.toLowerCase();
  if (!limpo || limpo.length < 2 || COMANDOS_REINICIO.includes(lower) || COMANDOS_SAIDA.includes(lower)) {
    return { valido: false, nomeLimpo: '' };
  }
  if (!/^[A-Za-zÀ-ÖØ-öø-ÿ\s]+$/.test(limpo)) {
    return { valido: false, nomeLimpo: '' };
  }
  const apenasLetras = limpo.replace(/\s+/g, '');
  if (apenasLetras.length < 2) {
    return { valido: false, nomeLimpo: '' };
  }
  return { valido: true, nomeLimpo: limpo };
}

function normalizar(texto?: string | null): string {
  return (texto || '').trim().toLowerCase();
}

function gerarProtocolo(): string {
  const agora = new Date();
  const yy = String(agora.getUTCFullYear()).slice(-2);
  const mm = String(agora.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(agora.getUTCDate()).padStart(2, '0');
  const aleatorio = Math.floor(1000 + Math.random() * 9000);
  return `${yy}${mm}${dd}${aleatorio}`;
}

export class ChatbotService {
  // -------------------------------------------------------------
  // Fluxos
  // -------------------------------------------------------------

  async listarFluxos(canalFiltro?: string): Promise<Fluxo[]> {
    if (!isDbConnected) {
      return memoryStore.listarFluxos(canalFiltro);
    }

    const params: any[] = [];
    let whereClause = '';
    if (canalFiltro === 'whatsapp' || canalFiltro === 'site') {
      whereClause = 'WHERE COALESCE(f."Canal", \'whatsapp\') = $1';
      params.push(canalFiltro);
    }

    const query = `
      SELECT 
        f."Id" as id,
        f."Nome" as nome,
        COALESCE(f."Canal", 'whatsapp') as canal,
        f."Status" as status,
        f."DataCriacao" as "dataCriacao",
        f."EhPadrao" as "ehPadrao",
        COALESCE(fm.total, 0) as "totalPassos",
        COALESCE(c.total, 0) as "totalConversas"
      FROM "Fluxos" f
      LEFT JOIN (
        SELECT "FluxoId", COUNT(*) as total 
        FROM "FluxoMensagens" 
        GROUP BY "FluxoId"
      ) fm ON fm."FluxoId" = f."Id"
      LEFT JOIN (
        SELECT "FluxoId", COUNT(*) as total 
        FROM "Conversas" 
        WHERE "FluxoId" IS NOT NULL
        GROUP BY "FluxoId"
      ) c ON c."FluxoId" = f."Id"
      ${whereClause}
      ORDER BY f."EhPadrao" DESC, f."Id" DESC;
    `;
    const res = await pool.query(query, params);
    return res.rows.map(r => ({
      ...r,
      canal: normalizarCanal(r.canal),
      totalPassos: parseInt(r.totalPassos, 10),
      totalConversas: parseInt(r.totalConversas, 10)
    }));
  }

  async obterFluxo(id: number): Promise<FluxoBuilderViewModel | null> {
    if (!isDbConnected) {
      return memoryStore.obterFluxo(id);
    }
    const fRes = await pool.query(
      'SELECT "Id" as id, "Nome" as nome, COALESCE("Canal", \'whatsapp\') as canal, "Status" as status, "EhPadrao" as "ehPadrao" FROM "Fluxos" WHERE "Id" = $1',
      [id]
    );
    if (fRes.rowCount === 0) return null;
    const fluxo = fRes.rows[0];

    const nosRes = await pool.query(`
      SELECT 
        fm."Id" as id,
        fm."Titulo" as titulo,
        fm."EhInicio" as "ehInicio",
        fm."PosX" as "posX",
        fm."PosY" as "posY",
        fm."ProximaFluxoMensagemId" as "proximoId",
        m."Conteudo" as conteudo
      FROM "FluxoMensagens" fm
      JOIN "Mensagens" m ON m."Id" = fm."MensagemId"
      WHERE fm."FluxoId" = $1
      ORDER BY fm."Id" ASC
    `, [id]);

    const opcoesRes = await pool.query(`
      SELECT 
        r."Id" as id,
        r."FluxoMensagemAtualId" as "noId",
        r."PalavraChave" as "palavraChave",
        r."ProximaFluxoMensagemId" as "destinoId"
      FROM "Respostas" r
      JOIN "FluxoMensagens" fm ON fm."Id" = r."FluxoMensagemAtualId"
      WHERE fm."FluxoId" = $1
      ORDER BY r."Id" ASC
    `, [id]);

    const opcoesPorNo = new Map<number, any[]>();
    for (const op of opcoesRes.rows) {
      if (!opcoesPorNo.has(op.noId)) opcoesPorNo.set(op.noId, []);
      opcoesPorNo.get(op.noId)!.push({
        id: op.id,
        palavraChave: op.palavraChave,
        destinoId: op.destinoId
      });
    }

    const nos: NoBuilder[] = nosRes.rows.map(n => ({
      id: n.id,
      titulo: n.titulo,
      conteudo: n.conteudo || '',
      ehInicio: n.ehInicio,
      posX: n.posX,
      posY: n.posY,
      proximoId: n.proximoId,
      opcoes: opcoesPorNo.get(n.id) || []
    }));

    return {
      id: fluxo.id,
      nome: fluxo.nome,
      canal: normalizarCanal(fluxo.canal),
      status: fluxo.status,
      ehPadrao: fluxo.ehPadrao,
      nos
    };
  }

  async criarFluxo(nome: string, canal: CanalTipo = 'whatsapp'): Promise<FluxoBuilderViewModel> {
    const canalNormalizado = normalizarCanal(canal);
    if (!isDbConnected) {
      return memoryStore.criarFluxo(nome, canalNormalizado);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const insFluxo = await client.query(
        'INSERT INTO "Fluxos" ("Nome", "Canal", "Status", "DataCriacao", "EhPadrao") VALUES ($1, $2, true, NOW(), false) RETURNING "Id" as id, "Nome" as nome, "Canal" as canal, "Status" as status, "EhPadrao" as "ehPadrao"',
        [nome.trim(), canalNormalizado]
      );
      const fluxoId = insFluxo.rows[0].id;

      // Mensagem inicial de boas-vindas padrão
      const insMsg = await client.query(
        'INSERT INTO "Mensagens" ("Conteudo") VALUES ($1) RETURNING "Id" as id',
        ['Olá! 👋 Seja bem-vindo(a). Digite *1* para começar.']
      );
      const msgId = insMsg.rows[0].id;

      await client.query(
        'INSERT INTO "FluxoMensagens" ("FluxoId", "MensagemId", "Titulo", "EhInicio", "PosX", "PosY", "ProximaFluxoMensagemId") VALUES ($1, $2, $3, true, 120, 160, NULL)',
        [fluxoId, msgId, 'Boas-vindas']
      );

      await client.query('COMMIT');
      return (await this.obterFluxo(fluxoId))!;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async duplicarFluxo(fluxoOrigemId: number, novoNome?: string, canalDestino?: CanalTipo): Promise<FluxoBuilderViewModel | null> {
    if (!isDbConnected) {
      return memoryStore.duplicarFluxo(fluxoOrigemId, novoNome, canalDestino);
    }
    const origem = await this.obterFluxo(fluxoOrigemId);
    if (!origem) return null;

    const canalFinal = normalizarCanal(canalDestino || (origem.canal === 'whatsapp' ? 'site' : 'whatsapp'));
    const nomeFinal = (novoNome && novoNome.trim()) ? novoNome.trim() : `${origem.nome} - ${canalFinal === 'site' ? 'Site' : 'WhatsApp'}`;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const novoFluxoRes = await client.query(
        `INSERT INTO "Fluxos" ("Nome", "Canal", "Status", "DataCriacao", "EhPadrao") VALUES ($1, $2, true, NOW(), false) RETURNING "Id"`,
        [nomeFinal, canalFinal]
      );
      const novoFluxoId = novoFluxoRes.rows[0].Id;

      const mapaNos = new Map<number, number>();
      for (const no of origem.nos) {
        const msgIns = await client.query(
          `INSERT INTO "Mensagens" ("Conteudo") VALUES ($1) RETURNING "Id"`,
          [no.conteudo]
        );
        const noIns = await client.query(
          `INSERT INTO "FluxoMensagens" ("FluxoId", "MensagemId", "Titulo", "EhInicio", "PosX", "PosY", "ProximaFluxoMensagemId")
           VALUES ($1, $2, $3, $4, $5, $6, NULL) RETURNING "Id"`,
          [novoFluxoId, msgIns.rows[0].Id, no.titulo || '', no.ehInicio, no.posX, no.posY]
        );
        mapaNos.set(no.id, noIns.rows[0].Id);
      }

      for (const no of origem.nos) {
        if (no.proximoId && mapaNos.has(no.proximoId)) {
          await client.query(
            `UPDATE "FluxoMensagens" SET "ProximaFluxoMensagemId" = $1 WHERE "Id" = $2`,
            [mapaNos.get(no.proximoId), mapaNos.get(no.id)]
          );
        }
        for (const op of no.opcoes) {
          const novoAtual = mapaNos.get(no.id);
          const novoDest = op.destinoId ? mapaNos.get(op.destinoId) : null;
          if (novoAtual && novoDest) {
            await client.query(
              `INSERT INTO "Respostas" ("FluxoMensagemAtualId", "PalavraChave", "ProximaFluxoMensagemId") VALUES ($1, $2, $3)`,
              [novoAtual, op.palavraChave, novoDest]
            );
          }
        }
      }

      await client.query('COMMIT');
      return await this.obterFluxo(novoFluxoId);
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async renomearFluxo(fluxoId: number, nome: string): Promise<boolean> {
    if (!nome.trim()) return false;
    if (!isDbConnected) {
      return memoryStore.renomearFluxo(fluxoId, nome);
    }
    const res = await pool.query('UPDATE "Fluxos" SET "Nome" = $1 WHERE "Id" = $2', [nome.trim(), fluxoId]);
    return (res.rowCount ?? 0) > 0;
  }

  async alternarStatusFluxo(fluxoId: number): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.alternarStatus(fluxoId);
    }
    const res = await pool.query(`
      UPDATE "Fluxos"
      SET 
        "Status" = NOT "Status",
        "EhPadrao" = CASE WHEN "Status" = true THEN false ELSE "EhPadrao" END
      WHERE "Id" = $1
      RETURNING "Status" as status
    `, [fluxoId]);
    return (res.rowCount ?? 0) > 0;
  }

  async definirFluxoPadrao(fluxoId: number): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.definirPadrao(fluxoId);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const fRes = await client.query('SELECT COALESCE("Canal", \'whatsapp\') as canal FROM "Fluxos" WHERE "Id" = $1', [fluxoId]);
      if (fRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const canal = normalizarCanal(fRes.rows[0].canal);
      await client.query(
        'UPDATE "Fluxos" SET "EhPadrao" = false WHERE "EhPadrao" = true AND COALESCE("Canal", \'whatsapp\') = $1 AND "Id" != $2',
        [canal, fluxoId]
      );
      const res = await client.query('UPDATE "Fluxos" SET "EhPadrao" = true, "Status" = true WHERE "Id" = $1', [fluxoId]);
      await client.query('COMMIT');
      return (res.rowCount ?? 0) > 0;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async obterFluxoPadraoPorCanal(canal: CanalTipo): Promise<number | null> {
    const canalNorm = normalizarCanal(canal);
    if (!isDbConnected) {
      return memoryStore.obterFluxoPadraoPorCanal(canalNorm);
    }
    const res = await pool.query(
      `SELECT "Id" FROM "Fluxos"
       WHERE COALESCE("Canal", 'whatsapp') = $1 AND "Status" = true
       ORDER BY "EhPadrao" DESC, "Id" ASC
       LIMIT 1`,
      [canalNorm]
    );
    if ((res.rowCount ?? 0) > 0) return res.rows[0].Id;

    const fallback = await pool.query(
      `SELECT "Id" FROM "Fluxos" WHERE COALESCE("Canal", 'whatsapp') = $1 ORDER BY "Id" ASC LIMIT 1`,
      [canalNorm]
    );
    return fallback.rows[0]?.Id || null;
  }

  async excluirFluxo(fluxoId: number): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.excluirFluxo(fluxoId);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const nosRes = await client.query('SELECT "Id", "MensagemId" FROM "FluxoMensagens" WHERE "FluxoId" = $1', [fluxoId]);
      const nosIds = nosRes.rows.map(r => r.Id);
      const msgIds = nosRes.rows.map(r => r.MensagemId);

      await client.query('DELETE FROM "Conversas" WHERE "FluxoId" = $1 OR "FluxoMensagemAtualId" = ANY($2::int[])', [fluxoId, nosIds]);

      if (nosIds.length > 0) {
        await client.query('DELETE FROM "Respostas" WHERE "FluxoMensagemAtualId" = ANY($1::int[]) OR "ProximaFluxoMensagemId" = ANY($1::int[])', [nosIds]);
        await client.query('UPDATE "FluxoMensagens" SET "ProximaFluxoMensagemId" = NULL WHERE "FluxoId" = $1', [fluxoId]);
        await client.query('DELETE FROM "FluxoMensagens" WHERE "FluxoId" = $1', [fluxoId]);
      }

      if (msgIds.length > 0) {
        await client.query('DELETE FROM "Mensagens" WHERE "Id" = ANY($1::int[])', [msgIds]);
      }

      const res = await client.query('DELETE FROM "Fluxos" WHERE "Id" = $1', [fluxoId]);
      await client.query('COMMIT');
      return (res.rowCount ?? 0) > 0;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // -------------------------------------------------------------
  // Construtor Visual (Nós e Conexões)
  // -------------------------------------------------------------

  async criarNo(fluxoId: number, conteudo: string, posX: number, posY: number, titulo?: string): Promise<number> {
    if (!isDbConnected) {
      return memoryStore.criarNo(fluxoId, conteudo, posX, posY, titulo);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const msgRes = await client.query(
        'INSERT INTO "Mensagens" ("Conteudo") VALUES ($1) RETURNING "Id" as id',
        [conteudo || 'Nova mensagem']
      );
      const msgId = msgRes.rows[0].id;

      const countRes = await client.query('SELECT COUNT(*) as count FROM "FluxoMensagens" WHERE "FluxoId" = $1', [fluxoId]);
      const ehInicio = parseInt(countRes.rows[0].count, 10) === 0;

      const noRes = await client.query(
        'INSERT INTO "FluxoMensagens" ("FluxoId", "MensagemId", "Titulo", "EhInicio", "PosX", "PosY", "ProximaFluxoMensagemId") VALUES ($1, $2, $3, $4, $5, $6, NULL) RETURNING "Id" as id',
        [fluxoId, msgId, titulo || '', ehInicio, posX, posY]
      );

      await client.query('COMMIT');
      return noRes.rows[0].id;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async atualizarNo(noId: number, conteudo: string, titulo?: string): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.atualizarNo(noId, conteudo, titulo);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const noRes = await client.query('SELECT "MensagemId" FROM "FluxoMensagens" WHERE "Id" = $1', [noId]);
      if (noRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const msgId = noRes.rows[0].MensagemId;

      await client.query('UPDATE "Mensagens" SET "Conteudo" = $1 WHERE "Id" = $2', [conteudo, msgId]);
      if (titulo !== undefined) {
        await client.query('UPDATE "FluxoMensagens" SET "Titulo" = $1 WHERE "Id" = $2', [titulo, noId]);
      }
      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async salvarPosicao(noId: number, posX: number, posY: number): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.salvarPosicao(noId, posX, posY);
    }
    const res = await pool.query(
      'UPDATE "FluxoMensagens" SET "PosX" = $1, "PosY" = $2 WHERE "Id" = $3',
      [posX, posY, noId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async salvarPosicoes(posicoes: { noId: number; posX: number; posY: number }[]): Promise<boolean> {
    if (!isDbConnected) {
      for (const pos of posicoes) {
        memoryStore.salvarPosicao(pos.noId, pos.posX, pos.posY);
      }
      return true;
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const pos of posicoes) {
        await client.query(
          'UPDATE "FluxoMensagens" SET "PosX" = $1, "PosY" = $2 WHERE "Id" = $3',
          [pos.posX, pos.posY, pos.noId]
        );
      }
      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async definirNoInicial(noId: number): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.definirInicio(noId);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const noRes = await client.query('SELECT "FluxoId" FROM "FluxoMensagens" WHERE "Id" = $1', [noId]);
      if (noRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const fluxoId = noRes.rows[0].FluxoId;

      await client.query('UPDATE "FluxoMensagens" SET "EhInicio" = false WHERE "FluxoId" = $1', [fluxoId]);
      await client.query('UPDATE "FluxoMensagens" SET "EhInicio" = true WHERE "Id" = $1', [noId]);
      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async conectarSequencial(origemId: number, destinoId: number | null): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.conectarSequencial(origemId, destinoId);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (destinoId !== null) {
        if (origemId === destinoId) {
          await client.query('ROLLBACK');
          return false;
        }
        // Se conectou sequencial, remove opções de menu anteriores
        await client.query('DELETE FROM "Respostas" WHERE "FluxoMensagemAtualId" = $1', [origemId]);
      }
      const res = await client.query('UPDATE "FluxoMensagens" SET "ProximaFluxoMensagemId" = $1 WHERE "Id" = $2', [destinoId, origemId]);
      await client.query('COMMIT');
      return (res.rowCount ?? 0) > 0;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async criarOpcao(noMenuId: number, palavraChave: string, destinoId?: number | null, conteudoNovoNo?: string): Promise<boolean> {
    const chave = normalizar(palavraChave);
    if (!chave) return false;

    if (!isDbConnected) {
      return memoryStore.criarOpcao(noMenuId, palavraChave, destinoId, conteudoNovoNo);
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const menuRes = await client.query('SELECT "FluxoId", "PosX", "PosY" FROM "FluxoMensagens" WHERE "Id" = $1', [noMenuId]);
      if (menuRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const menu = menuRes.rows[0];

      const existe = await client.query('SELECT "Id" FROM "Respostas" WHERE "FluxoMensagemAtualId" = $1 AND "PalavraChave" = $2', [noMenuId, chave]);
      if ((existe.rowCount ?? 0) > 0) {
        await client.query('ROLLBACK');
        return false;
      }

      let finalDestinoId = destinoId;
      if (!finalDestinoId) {
        // Criar nó automático ao lado
        const opCountRes = await client.query('SELECT COUNT(*) as c FROM "Respostas" WHERE "FluxoMensagemAtualId" = $1', [noMenuId]);
        const opCount = parseInt(opCountRes.rows[0].c, 10);

        const msgRes = await client.query('INSERT INTO "Mensagens" ("Conteudo") VALUES ($1) RETURNING "Id"', [conteudoNovoNo || `Resposta para "${chave}"`]);
        const novoNoRes = await client.query(
          'INSERT INTO "FluxoMensagens" ("FluxoId", "MensagemId", "Titulo", "EhInicio", "PosX", "PosY", "ProximaFluxoMensagemId") VALUES ($1, $2, $3, false, $4, $5, NULL) RETURNING "Id"',
          [menu.FluxoId, msgRes.rows[0].Id, `Passo ${chave}`, menu.PosX + 340, menu.PosY + opCount * 160]
        );
        finalDestinoId = novoNoRes.rows[0].Id;
      }

      // Ao virar menu, nó perde próximo sequencial
      await client.query('UPDATE "FluxoMensagens" SET "ProximaFluxoMensagemId" = NULL WHERE "Id" = $1', [noMenuId]);

      await client.query(
        'INSERT INTO "Respostas" ("FluxoMensagemAtualId", "PalavraChave", "ProximaFluxoMensagemId") VALUES ($1, $2, $3)',
        [noMenuId, chave, finalDestinoId]
      );

      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async atualizarOpcao(opcaoId: number, palavraChave: string, destinoId: number): Promise<boolean> {
    const chave = normalizar(palavraChave);
    if (!chave) return false;
    if (!isDbConnected) {
      return memoryStore.atualizarOpcao(opcaoId, palavraChave, destinoId);
    }
    const res = await pool.query(
      'UPDATE "Respostas" SET "PalavraChave" = $1, "ProximaFluxoMensagemId" = $2 WHERE "Id" = $3',
      [chave, destinoId, opcaoId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async excluirOpcao(opcaoId: number): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.excluirOpcao(opcaoId);
    }
    const res = await pool.query('DELETE FROM "Respostas" WHERE "Id" = $1', [opcaoId]);
    return (res.rowCount ?? 0) > 0;
  }

  async excluirNo(noId: number): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.excluirNo(noId);
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const noRes = await client.query('SELECT "FluxoId", "MensagemId", "EhInicio" FROM "FluxoMensagens" WHERE "Id" = $1', [noId]);
      if (noRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return false;
      }
      const { FluxoId, MensagemId, EhInicio } = noRes.rows[0];

      // Solta sequenciais e opções apontando para cá
      await client.query('UPDATE "FluxoMensagens" SET "ProximaFluxoMensagemId" = NULL WHERE "ProximaFluxoMensagemId" = $1', [noId]);
      await client.query('DELETE FROM "Respostas" WHERE "ProximaFluxoMensagemId" = $1', [noId]);
      await client.query('DELETE FROM "Respostas" WHERE "FluxoMensagemAtualId" = $1', [noId]);

      await client.query('UPDATE "Conversas" SET "FluxoMensagemAtualId" = NULL, "Finalizada" = true WHERE "FluxoMensagemAtualId" = $1', [noId]);

      await client.query('DELETE FROM "FluxoMensagens" WHERE "Id" = $1', [noId]);

      // Verifica se a mensagem ainda é usada
      const emUso = await client.query('SELECT "Id" FROM "FluxoMensagens" WHERE "MensagemId" = $1', [MensagemId]);
      if (emUso.rowCount === 0) {
        await client.query('DELETE FROM "Mensagens" WHERE "Id" = $1', [MensagemId]);
      }

      // Se era nó de início, promove outro
      if (EhInicio) {
        const cand = await client.query('SELECT "Id" FROM "FluxoMensagens" WHERE "FluxoId" = $1 ORDER BY "Id" ASC LIMIT 1', [FluxoId]);
        if ((cand.rowCount ?? 0) > 0) {
          await client.query('UPDATE "FluxoMensagens" SET "EhInicio" = true WHERE "Id" = $1', [cand.rows[0].Id]);
        }
      }

      await client.query('COMMIT');
      return true;
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // -------------------------------------------------------------
  // Motor do Chatbot (Execução das Conversas)
  // -------------------------------------------------------------

  async obterNoInicial(fluxoId: number): Promise<number | null> {
    const res = await pool.query(
      'SELECT "Id" FROM "FluxoMensagens" WHERE "FluxoId" = $1 ORDER BY "EhInicio" DESC, "Id" ASC LIMIT 1',
      [fluxoId]
    );
    return res.rows[0]?.Id || null;
  }

  async iniciarConversa(telefoneOuSessao: string, fluxoId: number, canal: string, nomeContato?: string, jidOriginal?: string): Promise<RespostaBot> {
    if (!isDbConnected) {
      return memoryStore.iniciarConversa(telefoneOuSessao, fluxoId, canal, nomeContato, jidOriginal);
    }
    const canalNorm = (canal || 'whatsapp').trim().toLowerCase();
    const isSite = canalNorm === 'site';

    const noInicialId = await this.obterNoInicial(fluxoId);
    if (!noInicialId) {
      return { sucesso: false, mensagens: ['Este fluxo ainda não tem nenhuma mensagem configurada.'], opcoes: [] };
    }

    const protocolo = gerarProtocolo();
    const identificador = telefoneOuSessao.trim();
    const validacaoNome = isSite ? validarNomeVisitante(nomeContato) : { valido: false, nomeLimpo: '' };

    const client = await pool.connect();
    let conversaId = 0;
    let nomeVisitanteFinal: string | null = validacaoNome.valido ? validacaoNome.nomeLimpo : null;
    let aguardandoNome = false;

    try {
      await client.query('BEGIN');
      const convRes = isSite
        ? await client.query(
            'SELECT "Id", "NomeVisitante", "NomeContato" FROM "Conversas" WHERE "SessionId" = $1 AND "Canal" = \'site\' ORDER BY "Id" DESC LIMIT 1',
            [identificador]
          )
        : await client.query(
            'SELECT "Id", "NomeVisitante", "NomeContato" FROM "Conversas" WHERE "TelefoneUsuario" = $1 AND "Canal" = $2 ORDER BY "Id" DESC LIMIT 1',
            [identificador, canalNorm]
          );

      if (isSite && !nomeVisitanteFinal && (convRes.rowCount ?? 0) > 0) {
        const salvo = convRes.rows[0].NomeVisitante || convRes.rows[0].NomeContato;
        if (validarNomeVisitante(salvo).valido) {
          nomeVisitanteFinal = salvo.trim();
        }
      }

      aguardandoNome = isSite && !nomeVisitanteFinal;
      const variaveis = nomeVisitanteFinal ? JSON.stringify({ nome: nomeVisitanteFinal }) : '{}';

      if ((convRes.rowCount ?? 0) === 0) {
        const ins = await client.query(`
          INSERT INTO "Conversas" 
            ("Protocolo", "TelefoneUsuario", "SessionId", "Canal", "FluxoId", "FluxoMensagemAtualId", "NomeContato", "NomeVisitante", "AguardandoNome", "Status", "VariaveisSessao", "Finalizada", "EmAtendimentoHumano", "JidOriginal", "DataInicio", "DataUltimaInteracao")
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ativa', $10::jsonb, false, false, $11, NOW(), NOW())
          RETURNING "Id"
        `, [
          protocolo,
          isSite ? null : identificador,
          isSite ? identificador : null,
          canalNorm,
          fluxoId,
          noInicialId,
          isSite ? nomeVisitanteFinal : (nomeContato || null),
          isSite ? nomeVisitanteFinal : null,
          aguardandoNome,
          variaveis,
          isSite ? null : (jidOriginal || null)
        ]);
        conversaId = ins.rows[0].Id;
      } else {
        conversaId = convRes.rows[0].Id;
        await client.query(`
          UPDATE "Conversas" 
          SET 
            "Protocolo" = $1,
            "FluxoId" = $2,
            "FluxoMensagemAtualId" = $3,
            "Finalizada" = false,
            "Status" = 'ativa',
            "EmAtendimentoHumano" = false,
            "AguardandoNome" = $4,
            "NomeVisitante" = COALESCE($5, "NomeVisitante"),
            "NomeContato" = COALESCE($6, "NomeContato"),
            "VariaveisSessao" = CASE WHEN $5 IS NOT NULL THEN $7::jsonb ELSE COALESCE("VariaveisSessao", '{}'::jsonb) END,
            "JidOriginal" = COALESCE($8, "JidOriginal"),
            "DataInicio" = NOW(),
            "DataUltimaInteracao" = NOW()
          WHERE "Id" = $9
        `, [
          protocolo,
          fluxoId,
          noInicialId,
          aguardandoNome,
          isSite ? nomeVisitanteFinal : null,
          isSite ? nomeVisitanteFinal : (nomeContato || null),
          variaveis,
          isSite ? null : (jidOriginal || null),
          conversaId
        ]);
      }

      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }

    // Passo 0 do Site: se ainda não tem nome salvo, pergunta o nome antes do menu
    if (isSite && aguardandoNome) {
      const perguntaNome = 'Olá! Para começar, como posso te chamar?';
      await this.registrarHistorico(conversaId, 'saida', '', [perguntaNome], 'bot');
      return {
        sucesso: true,
        mensagens: [perguntaNome],
        opcoes: [],
        noAtualId: noInicialId,
        protocolo,
        finalizado: false,
        aguardandoNome: true,
        nomeVisitante: null,
        canal: 'site',
        conversaId
      };
    }

    const resposta = await this.percorrerAPartirDe(conversaId, noInicialId, nomeVisitanteFinal);
    resposta.protocolo = protocolo;
    resposta.canal = canalNorm;
    resposta.conversaId = conversaId;
    resposta.aguardandoNome = false;
    resposta.nomeVisitante = nomeVisitanteFinal;
    await this.registrarHistorico(conversaId, 'saida', '', resposta.mensagens, 'bot');
    return resposta;
  }

  async processarMensagem(telefoneOuSessao: string, texto: string, canal: string, nomeContato?: string, jidOriginal?: string): Promise<RespostaBot> {
    if (!isDbConnected) {
      return memoryStore.processarMensagem(telefoneOuSessao, texto, canal, nomeContato, jidOriginal);
    }
    const canalNorm = (canal || 'whatsapp').trim().toLowerCase();
    const isSite = canalNorm === 'site';
    const identificador = telefoneOuSessao.trim();
    const entrada = normalizar(texto);

    const convRes = isSite
      ? await pool.query(
          'SELECT "Id", "Protocolo", "FluxoId", "FluxoMensagemAtualId", "Finalizada", "NomeContato", "NomeVisitante", COALESCE("AguardandoNome", false) as "AguardandoNome", COALESCE("EmAtendimentoHumano", false) as "EmAtendimentoHumano" FROM "Conversas" WHERE "SessionId" = $1 AND "Canal" = \'site\' ORDER BY "Id" DESC LIMIT 1',
          [identificador]
        )
      : await pool.query(
          'SELECT "Id", "Protocolo", "FluxoId", "FluxoMensagemAtualId", "Finalizada", "NomeContato", "NomeVisitante", COALESCE("AguardandoNome", false) as "AguardandoNome", COALESCE("EmAtendimentoHumano", false) as "EmAtendimentoHumano" FROM "Conversas" WHERE "TelefoneUsuario" = $1 AND "Canal" = $2 ORDER BY "Id" DESC LIMIT 1',
          [identificador, canalNorm]
        );

    let conversa = convRes.rows[0];

    // Se estiver sob atendimento humano, o robô fica em silêncio absoluto
    if (conversa && !conversa.Finalizada && conversa.EmAtendimentoHumano) {
      if (entrada === '#bot' || entrada === 'ligar bot' || entrada === '/bot') {
        await pool.query('UPDATE "Conversas" SET "EmAtendimentoHumano" = false, "DataUltimaInteracao" = NOW() WHERE "Id" = $1', [conversa.Id]);
        const retornoBot: RespostaBot = {
          sucesso: true,
          mensagens: ['🤖 Robô de autoatendimento reativado! Como posso ajudar você agora?'],
          opcoes: [],
          protocolo: conversa.Protocolo,
          emAtendimentoHumano: false,
          canal: canalNorm,
          conversaId: conversa.Id,
          nomeVisitante: conversa.NomeVisitante || conversa.NomeContato || null
        };
        await this.registrarHistorico(conversa.Id, 'entrada', texto, undefined, 'visitante');
        await this.registrarHistorico(conversa.Id, 'saida', '', retornoBot.mensagens, 'bot');
        return retornoBot;
      }

      // Registra a mensagem do usuário no histórico para o atendente ver no painel
      await this.registrarHistorico(conversa.Id, 'entrada', texto, undefined, 'visitante');
      await pool.query('UPDATE "Conversas" SET "DataUltimaInteracao" = NOW() WHERE "Id" = $1', [conversa.Id]);
      return {
        sucesso: true,
        mensagens: [], // robô em silêncio
        opcoes: [],
        protocolo: conversa.Protocolo,
        emAtendimentoHumano: true,
        canal: canalNorm,
        conversaId: conversa.Id,
        nomeVisitante: conversa.NomeVisitante || conversa.NomeContato || null
      };
    }

    // Sem conversa ou já finalizada: inicia no fluxo padrão do canal correspondente
    if (!conversa || conversa.Finalizada || !conversa.FluxoMensagemAtualId) {
      const canalDoFluxo: CanalTipo = isSite ? 'site' : 'whatsapp';
      let fluxoPadraoId = conversa?.FluxoId;
      if (isSite || !fluxoPadraoId) {
        fluxoPadraoId = await this.obterFluxoPadraoPorCanal(canalDoFluxo);
      }

      if (!fluxoPadraoId) {
        return {
          sucesso: false,
          mensagens: [`Nenhum fluxo está publicado no momento para o canal ${canalDoFluxo}.`],
          opcoes: []
        };
      }

      if (conversa && !isSite) {
        await this.registrarHistorico(conversa.Id, 'entrada', texto, undefined, 'visitante');
      }

      const abertura = await this.iniciarConversa(identificador, fluxoPadraoId, canalNorm, nomeContato, jidOriginal);
      if (!conversa && !isSite) {
        const nova = await pool.query('SELECT "Id" FROM "Conversas" WHERE "TelefoneUsuario" = $1 AND "Canal" = $2 ORDER BY "Id" DESC LIMIT 1', [identificador, canalNorm]);
        if ((nova.rowCount ?? 0) > 0) {
          await this.registrarHistorico(nova.rows[0].Id, 'entrada', texto, undefined, 'visitante');
        }
      }
      return abertura;
    }

    const conversaId = conversa.Id;
    if (!isSite && nomeContato && conversa.NomeContato !== nomeContato) {
      await pool.query('UPDATE "Conversas" SET "NomeContato" = $1 WHERE "Id" = $2', [nomeContato, conversaId]);
    }
    if (!isSite && jidOriginal) {
      await pool.query('UPDATE "Conversas" SET "JidOriginal" = COALESCE("JidOriginal", $1) WHERE "Id" = $2', [jidOriginal, conversaId]);
    }

    await this.registrarHistorico(conversaId, 'entrada', texto, undefined, 'visitante');

    // ETAPA 0 DO SITE: Coleta e validação obrigatória do nome antes de qualquer menu
    if (isSite && (conversa.AguardandoNome || !conversa.NomeVisitante)) {
      const validacao = validarNomeVisitante(texto);
      if (!validacao.valido) {
        const pedirNovamente = 'Pode me dizer só seu primeiro nome?';
        await pool.query('UPDATE "Conversas" SET "AguardandoNome" = true, "DataUltimaInteracao" = NOW() WHERE "Id" = $1', [conversaId]);
        await this.registrarHistorico(conversaId, 'saida', '', [pedirNovamente], 'bot');
        return {
          sucesso: true,
          entradaInvalida: true,
          aguardandoNome: true,
          nomeVisitante: null,
          canal: 'site',
          conversaId,
          protocolo: conversa.Protocolo,
          noAtualId: conversa.FluxoMensagemAtualId,
          mensagens: [pedirNovamente],
          opcoes: []
        };
      }

      const nomeSalvo = validacao.nomeLimpo;
      await pool.query(
        `UPDATE "Conversas"
         SET "NomeVisitante" = $1, "NomeContato" = $1, "AguardandoNome" = false,
             "VariaveisSessao" = jsonb_set(COALESCE("VariaveisSessao", '{}'::jsonb), '{nome}', to_jsonb($1::text), true),
             "DataUltimaInteracao" = NOW()
         WHERE "Id" = $2`,
        [nomeSalvo, conversaId]
      );

      const noInicialId = await this.obterNoInicial(conversa.FluxoId);
      const respostaMenu = noInicialId
        ? await this.percorrerAPartirDe(conversaId, noInicialId, nomeSalvo)
        : { sucesso: true, mensagens: [], opcoes: [], finalizado: false };

      const saudacao = `Prazer, ${nomeSalvo}! Como posso te ajudar?`;
      respostaMenu.mensagens = [saudacao, ...respostaMenu.mensagens];
      respostaMenu.protocolo = conversa.Protocolo;
      respostaMenu.aguardandoNome = false;
      respostaMenu.nomeVisitante = nomeSalvo;
      respostaMenu.canal = 'site';
      respostaMenu.conversaId = conversaId;

      await this.registrarHistorico(conversaId, 'saida', '', respostaMenu.mensagens, 'bot');
      return respostaMenu;
    }

    // Comandos globais
    if (COMANDOS_SAIDA.includes(entrada)) {
      await pool.query('UPDATE "Conversas" SET "Finalizada" = true, "Status" = \'finalizada\', "DataUltimaInteracao" = NOW() WHERE "Id" = $1', [conversaId]);
      const despedida: RespostaBot = {
        sucesso: true,
        finalizado: true,
        protocolo: conversa.Protocolo,
        canal: canalNorm,
        conversaId,
        nomeVisitante: conversa.NomeVisitante || conversa.NomeContato || null,
        mensagens: ['Atendimento encerrado. Se precisar, é só mandar uma mensagem que eu começo de novo. 👋'],
        opcoes: []
      };
      await this.registrarHistorico(conversaId, 'saida', '', despedida.mensagens, 'bot');
      return despedida;
    }

    if (COMANDOS_REINICIO.includes(entrada) && conversa.FluxoId) {
      return await this.iniciarConversa(
        identificador,
        conversa.FluxoId,
        canalNorm,
        isSite ? (conversa.NomeVisitante || nomeContato) : nomeContato,
        jidOriginal
      );
    }

    // Resolver próximo passo
    const noAtualId = conversa.FluxoMensagemAtualId;
    const proximoNoId = await this.resolverProximoNo(noAtualId, texto);

    if (!proximoNoId) {
      const opcoesRes = await pool.query('SELECT "PalavraChave" as chave FROM "Respostas" WHERE "FluxoMensagemAtualId" = $1', [noAtualId]);
      const opcoes = opcoesRes.rows.map(r => r.chave);
      const invalida: RespostaBot = {
        sucesso: false,
        entradaInvalida: true,
        noAtualId,
        protocolo: conversa.Protocolo,
        canal: canalNorm,
        conversaId,
        nomeVisitante: conversa.NomeVisitante || conversa.NomeContato || null,
        opcoes,
        mensagens: [
          opcoes.length > 0
            ? `Não entendi 🤔 Responda com uma das opções: ${opcoes.join(', ')}.`
            : 'Não entendi. Digite *menu* para voltar ao início.'
        ]
      };
      await this.registrarHistorico(conversaId, 'saida', '', invalida.mensagens, 'bot');
      return invalida;
    }

    await pool.query('UPDATE "Conversas" SET "FluxoMensagemAtualId" = $1, "DataUltimaInteracao" = NOW() WHERE "Id" = $2', [proximoNoId, conversaId]);

    const nomeAtual = conversa.NomeVisitante || conversa.NomeContato || null;
    const resposta = await this.percorrerAPartirDe(conversaId, proximoNoId, nomeAtual);
    resposta.protocolo = conversa.Protocolo;
    resposta.canal = canalNorm;
    resposta.conversaId = conversaId;
    resposta.nomeVisitante = nomeAtual;
    await this.registrarHistorico(conversaId, 'saida', '', resposta.mensagens, 'bot');
    return resposta;
  }

  private async resolverProximoNo(noAtualId: number, textoDigitado: string): Promise<number | null> {
    const noRes = await pool.query('SELECT "ProximaFluxoMensagemId" FROM "FluxoMensagens" WHERE "Id" = $1', [noAtualId]);
    if (noRes.rowCount === 0) return null;

    const sequencialDestino = noRes.rows[0].ProximaFluxoMensagemId;
    const opcoesRes = await pool.query('SELECT "PalavraChave", "ProximaFluxoMensagemId" FROM "Respostas" WHERE "FluxoMensagemAtualId" = $1', [noAtualId]);

    // Caso sequencial sem opções
    if (sequencialDestino && opcoesRes.rowCount === 0) {
      return sequencialDestino;
    }

    // Caso Menu: busca casamento exato, substring e tolerância ortográfica PT-BR
    const busca = normalizar(textoDigitado);
    const entradaCorrigida = normalizarEntradaMunicipe(textoDigitado);

    // 1. Busca exata e substring
    for (const op of opcoesRes.rows) {
      if (op.PalavraChave === busca || op.PalavraChave === entradaCorrigida) return op.ProximaFluxoMensagemId;
    }

    for (const op of opcoesRes.rows) {
      if (op.PalavraChave.length > 2 && (busca.includes(op.PalavraChave) || entradaCorrigida.includes(op.PalavraChave))) {
        return op.ProximaFluxoMensagemId;
      }
    }

    // 2. Tolerância ortográfica PT-BR (Fuzzy / Levenshtein)
    for (const op of opcoesRes.rows) {
      if (verificarCorrespondenciaFuzzy(textoDigitado, op.PalavraChave)) {
        return op.ProximaFluxoMensagemId;
      }
    }

    return null;
  }

  private async percorrerAPartirDe(conversaId: number, noInicialId: number, nomeVisitante?: string | null): Promise<RespostaBot> {
    const resposta: RespostaBot = {
      sucesso: true,
      mensagens: [],
      opcoes: [],
      noAtualId: noInicialId,
      finalizado: false
    };

    const visitados = new Set<number>();
    let atualId: number | null = noInicialId;

    while (atualId && resposta.mensagens.length < LIMITE_MENSAGENS_POR_PASSO) {
      if (visitados.has(atualId)) break;
      visitados.add(atualId);

      const noRes: any = await pool.query(`
        SELECT fm."Id", fm."ProximaFluxoMensagemId", fm."EhInicio", m."Conteudo", fm."Titulo"
        FROM "FluxoMensagens" fm
        JOIN "Mensagens" m ON m."Id" = fm."MensagemId"
        WHERE fm."Id" = $1
      `, [atualId]);

      if (noRes.rowCount === 0) break;
      const no: any = noRes.rows[0];

      let msgLimpa = (no.Conteudo || '')
        .replace(/\[ATENDENTE\]|\[PAUSAR\]|\{\{pausar\}\}|\{\{atendente\}\}/gi, '')
        .replace(/\{\{nome\}\}/gi, nomeVisitante || 'Visitante')
        .trim();

      if (msgLimpa) {
        resposta.mensagens.push(msgLimpa);
      }
      resposta.noAtualId = no.Id;

      // Menu: busca se este nó possui opções de resposta
      const opRes = await pool.query('SELECT "PalavraChave" FROM "Respostas" WHERE "FluxoMensagemAtualId" = $1 ORDER BY "Id" ASC', [no.Id]);
      const temOpcoes = ((opRes.rowCount ?? 0) > 0);

      // Verificação se este nó transfere para atendente humano ou pausa o fluxo:
      // 1. O bloco inicial (EhInicio) NUNCA pausa o fluxo para atendente
      // 2. Um bloco com opções de menu (temOpcoes) NUNCA pausa o fluxo (ele aguarda a escolha do usuário)
      // 3. Deve possuir tag explícita ([ATENDENTE], [PAUSAR]) ou título específico de atendente
      const temTagAtendente = /\[atendente\]|\[pausar\]|\{\{pausar\}\}|\{\{atendente\}\}/i.test(no.Conteudo || '');
      const tituloAtendente = /^(chamar\s+|falar\s+com\s+)?atendente(\s+humano)?$|^atendimento\s+humano$/i.test((no.Titulo || '').trim());
      const ehAtendente = !no.EhInicio && !temOpcoes && (temTagAtendente || tituloAtendente);

      if (ehAtendente) {
        // Pausar o fluxo e passar para atendimento humano
        resposta.emAtendimentoHumano = true;
        if (conversaId) {
          try {
            await pool.query('UPDATE "Conversas" SET "EmAtendimentoHumano" = true, "DataUltimaInteracao" = NOW() WHERE "Id" = $1', [conversaId]);
          } catch {}
        }
        break; // Interrompe para não avançar mais nenhum nó
      }

      if (temOpcoes) {
        resposta.opcoes = opRes.rows.map(r => r.PalavraChave);
        break; // Para no menu esperando resposta do usuário
      }

      // Fim do fluxo
      if (!no.ProximaFluxoMensagemId) {
        resposta.finalizado = true;
        break;
      }

      atualId = no.ProximaFluxoMensagemId;
    }

    if (resposta.noAtualId) {
      await pool.query('UPDATE "Conversas" SET "FluxoMensagemAtualId" = $1, "Finalizada" = $2, "DataUltimaInteracao" = NOW() WHERE "Id" = $3', [
        resposta.noAtualId,
        resposta.finalizado || false,
        conversaId
      ]);
    }

    if (resposta.mensagens.length === 0) {
      resposta.mensagens.push('Este passo do fluxo está sem texto configurado.');
    }

    return resposta;
  }

  async registrarHistorico(
    conversaId: number,
    direcao: 'entrada' | 'saida',
    conteudo: string,
    respostasDoBot?: string[],
    remetente?: 'bot' | 'visitante' | 'funcionario'
  ) {
    if (!conversaId) return;
    const remFinal = remetente || (direcao === 'entrada' ? 'visitante' : 'bot');
    const client = await pool.connect();
    try {
      if (conteudo && conteudo.trim()) {
        await client.query(
          'INSERT INTO "HistoricoMensagens" ("ConversaId", "Direcao", "Remetente", "Conteudo", "DataEnvio") VALUES ($1, $2, $3, $4, NOW())',
          [conversaId, direcao, remFinal, conteudo.trim()]
        );
      }
      if (respostasDoBot && respostasDoBot.length > 0) {
        for (const msg of respostasDoBot) {
          if (msg && msg.trim()) {
            await client.query(
              'INSERT INTO "HistoricoMensagens" ("ConversaId", "Direcao", "Remetente", "Conteudo", "DataEnvio") VALUES ($1, $2, $3, $4, NOW())',
              [conversaId, 'saida', remetente || 'bot', msg.trim()]
            );
          }
        }
      }
    } finally {
      client.release();
    }
  }

  async obterHistoricoPorSessaoSite(sessionId: string): Promise<{
    conversaId: number;
    nomeVisitante: string | null;
    emAtendimentoHumano: boolean;
    aguardandoNome: boolean;
    mensagens: { id: number; direcao: 'entrada' | 'saida'; remetente: string; conteudo: string; data: string }[];
  } | null> {
    if (!isDbConnected) {
      return memoryStore.obterHistoricoPorSessaoSite(sessionId);
    }
    const convRes = await pool.query(
      'SELECT "Id", "NomeVisitante", "NomeContato", COALESCE("EmAtendimentoHumano", false) as "EmAtendimentoHumano", COALESCE("AguardandoNome", false) as "AguardandoNome" FROM "Conversas" WHERE "SessionId" = $1 AND "Canal" = \'site\' ORDER BY "Id" DESC LIMIT 1',
      [sessionId]
    );
    if (convRes.rowCount === 0) return null;
    const c = convRes.rows[0];
    const histRes = await pool.query(
      'SELECT "Id" as id, "Direcao" as direcao, COALESCE("Remetente", CASE WHEN "Direcao" = \'entrada\' THEN \'visitante\' ELSE \'bot\' END) as remetente, "Conteudo" as conteudo, "DataEnvio" as data FROM "HistoricoMensagens" WHERE "ConversaId" = $1 ORDER BY "Id" ASC',
      [c.Id]
    );
    return {
      conversaId: c.Id,
      nomeVisitante: c.NomeVisitante || c.NomeContato || null,
      emAtendimentoHumano: c.EmAtendimentoHumano,
      aguardandoNome: c.AguardandoNome,
      mensagens: histRes.rows.map(m => {
        const d = new Date(m.data);
        return {
          id: m.id,
          direcao: m.direcao,
          remetente: m.remetente,
          conteudo: m.conteudo,
          data: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        };
      })
    };
  }

  async alternarAtendimentoHumano(conversaId: number, emAtendimentoHumano: boolean): Promise<boolean> {
    if (!isDbConnected) {
      return memoryStore.alternarAtendimentoHumano(conversaId, emAtendimentoHumano).sucesso;
    }
    const res = await pool.query(
      'UPDATE "Conversas" SET "EmAtendimentoHumano" = $1, "DataUltimaInteracao" = NOW() WHERE "Id" = $2',
      [emAtendimentoHumano, conversaId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async obterConversa(conversaId: number): Promise<any | null> {
    if (!isDbConnected) {
      return memoryStore.obterConversa(conversaId);
    }
    const res = await pool.query('SELECT * FROM "Conversas" WHERE "Id" = $1', [conversaId]);
    return res.rows[0] || null;
  }

  async registrarMensagemAtendente(telefoneOuJid: string, texto: string): Promise<void> {
    const textoLimpo = (texto || '').trim();
    if (!textoLimpo) return;

    if (!isDbConnected) {
      const conv = memoryStore.obterConversaPorTelefoneOuJid(telefoneOuJid);
      if (conv) {
        const historicoConv = memoryStore.historico.filter(h => h.conversaId === conv.id && h.direcao === 'saida');
        const ultima = historicoConv[historicoConv.length - 1];
        if (ultima && ultima.conteudo.trim() === textoLimpo && Date.now() - new Date(ultima.data).getTime() < 15000) {
          return; // Evita duplicação de eco do servidor
        }
        memoryStore.registrarHistorico(conv.id, 'saida', textoLimpo, undefined, 'funcionario');
      }
      return;
    }

    const tel = telefoneOuJid.split('@')[0];
    const res = await pool.query(
      'SELECT "Id" FROM "Conversas" WHERE "TelefoneUsuario" = $1 OR "JidOriginal" = $2 ORDER BY "Id" DESC LIMIT 1',
      [tel, telefoneOuJid]
    );
    if (res.rowCount && res.rowCount > 0) {
      const conversaId = res.rows[0].Id;
      // Evita duplicar se a mesma mensagem de saída foi gravada nos últimos 15 segundos
      const dupCheck = await pool.query(
        `SELECT "Id" FROM "HistoricoMensagens"
         WHERE "ConversaId" = $1 AND "Direcao" = 'saida' AND TRIM("Conteudo") = $2
           AND "DataEnvio" >= NOW() - INTERVAL '15 seconds'
         LIMIT 1`,
        [conversaId, textoLimpo]
      );
      if (dupCheck.rowCount && dupCheck.rowCount > 0) {
        return;
      }
      await this.registrarHistorico(conversaId, 'saida', textoLimpo, undefined, 'funcionario');
    }
  }
}

export const chatbotService = new ChatbotService();
